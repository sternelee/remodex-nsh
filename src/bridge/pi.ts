/**
 * Pi support: the bridge owns `pi --mode rpc` children and translates their
 * events into the Codex vocabulary the phone already understands, so Pi tasks
 * share the Tasks list, timeline, steering and interruption with Codex.
 *
 * Pi has no app-server, so unlike Codex there is nothing to point the bridge
 * at: every Pi thread is a child process plus a machine-local thread registry.
 */
import { randomId } from "../core/encoding";
import {
  asArray,
  asNumber,
  asObject,
  asString,
  asTrimmedString,
  type JsonObject,
  type JsonValue,
} from "../core/json";
import { buildErrorResponse, type BridgeHandler, type BridgeRpcRequest } from "./router";
import {
  createPiLaunchPlan,
  createPiRpcClient,
  PiError,
  PI_THREAD_PREFIX,
  type PiRpcClient,
  type PiSpawn,
} from "./pi-rpc";

export { PI_THREAD_PREFIX } from "./pi-rpc";

export const PI_MODELS_METHOD = "remodex/pi/models";
export const PI_HEALTH_METHOD = "pi/health";
export const PI_THREAD_STORE_FILE = "pi-threads.json";
export const PI_MAX_THREADS = 100;
const PI_PROMPT_TIMEOUT_MS = 30_000;
/** Live `pi` children kept around for quick follow-ups; older idle ones are reaped. */
const PI_MAX_CHANNELS = 4;
const PI_LOCAL_METHODS: string[] = [PI_MODELS_METHOD, "pi/models", PI_HEALTH_METHOD];
const PI_THREAD_METHODS = new Set([
  "thread/start",
  "thread/read",
  "thread/list",
  "thread/name/set",
  "thread/compact/start",
  "turn/start",
  "turn/steer",
  "turn/interrupt",
]);
const PI_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export interface PiModel {
  id: string;
  name: string;
  provider: string;
  modelId: string;
  reasoning: boolean;
  contextWindow: number | null;
}

export interface PiThreadRecord {
  id: string;
  sessionId: string;
  cwd: string;
  title: string;
  provider: string;
  modelId: string;
  model: string;
  thinkingLevel: string;
  createdAt: number;
  updatedAt: number;
}

export interface PiThreadStore {
  list(): Promise<PiThreadRecord[]>;
  get(id: string): Promise<PiThreadRecord | null>;
  upsert(record: PiThreadRecord): Promise<PiThreadRecord>;
  touch(id: string, patch: Partial<PiThreadRecord>): Promise<void>;
}

/** `pi/<provider>/<modelId>` — the model id shape the phone sends back. */
export function piModelId(provider: string, modelId: string): string {
  return `pi/${provider}/${modelId}`;
}

/** Splits a `pi/<provider>/<modelId>` id; plain ids stay provider-less. */
export function parsePiModelId(value: unknown): { provider: string; modelId: string } | null {
  const text = asTrimmedString(value);
  if (!text.startsWith("pi/")) return null;
  const rest = text.slice(3);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;
  return { provider: rest.slice(0, slash), modelId: rest.slice(slash + 1) };
}

export function isPiThreadId(value: unknown): boolean {
  const text = asTrimmedString(value);
  return Boolean(text && text.startsWith(PI_THREAD_PREFIX) && text.length > PI_THREAD_PREFIX.length);
}

/** Pi session ids live in the thread id, so `--session-id` stays recoverable. */
export function piSessionIdForThread(threadId: string): string {
  const text = asTrimmedString(threadId) ?? "";
  return text.startsWith(PI_THREAD_PREFIX) ? text.slice(PI_THREAD_PREFIX.length) : text;
}

export function normalizePiThinkingLevel(value: unknown): string | null {
  const text = (asTrimmedString(value) ?? "").toLowerCase();
  if (!text) return null;
  return PI_THINKING_LEVELS.has(text) ? text : null;
}

/** Flattens `get_available_models` into the flat rows the picker uses. */
export function decodePiModels(value: JsonValue | undefined): PiModel[] {
  const record = asObject(value) ?? {};
  const rows = asArray(record.models) ?? asArray(value) ?? [];
  const models: PiModel[] = [];
  for (const entry of rows) {
    const model = asObject(entry);
    if (!model) continue;
    const provider = asTrimmedString(model.provider);
    const modelId = asTrimmedString(model.id);
    if (!provider || !modelId) continue;
    const name = asTrimmedString(model.name) || modelId;
    models.push({
      id: piModelId(provider, modelId),
      name,
      provider,
      modelId,
      reasoning: model.reasoning === true,
      contextWindow: asNumber(model.contextWindow),
    });
  }
  models.sort((left, right) => left.provider.localeCompare(right.provider) || left.name.localeCompare(right.name));
  return models;
}

function emptyStore(): PiThreadRecord[] {
  return [];
}

/**
 * File-backed registry of Pi threads. Pi itself only knows sessions by id, so
 * the bridge keeps the cwd/title/model it showed the phone.
 */
export function createPiThreadStore(options: {
  path: string;
  read: (path: string) => Promise<string | null>;
  write: (path: string, text: string) => Promise<void>;
  now: () => number;
}): PiThreadStore {
  let cache: PiThreadRecord[] | null = null;
  let loaded = false;

  const load = async (): Promise<PiThreadRecord[]> => {
    if (loaded && cache) return cache;
    let raw: string | null = null;
    try {
      raw = await options.read(options.path);
    } catch {
      raw = null;
    }
    const parsed = raw ? (() => {
      try {
        return JSON.parse(raw) as JsonValue;
      } catch {
        return null;
      }
    })() : null;
    const rows = asArray(asObject(parsed)?.threads) ?? [];
    const records: PiThreadRecord[] = [];
    for (const row of rows) {
      const record = asPiThreadRecord(row);
      if (record) records.push(record);
    }
    cache = records;
    loaded = true;
    return records;
  };

  const save = async (records: PiThreadRecord[]): Promise<void> => {
    // The file keeps the newest records only, so the cache holds the same slice;
    // otherwise the list would grow past the cap until the next reload.
    const capped = records.slice(0, PI_MAX_THREADS);
    const body = JSON.stringify({ version: 1, threads: capped }, null, 2);
    await options.write(options.path, body);
    cache = capped;
    loaded = true;
  };

  return {
    async list() {
      const records = await load();
      return [...records].sort((left, right) => right.updatedAt - left.updatedAt);
    },
    async get(id) {
      const records = await load();
      return records.find((record) => record.id === id) ?? null;
    },
    async upsert(record) {
      const records = await load();
      const next = records.filter((entry) => entry.id !== record.id);
      next.unshift(record);
      await save(next);
      return record;
    },
    async touch(id, patch) {
      const records = await load();
      const index = records.findIndex((entry) => entry.id === id);
      if (index < 0) return;
      records[index] = { ...records[index], ...patch, updatedAt: patch.updatedAt ?? options.now() };
      await save(records);
    },
  };
}

/** In-memory store for tests and for hosts without a data directory. */
export function createMemoryPiThreadStore(now: () => number): PiThreadStore {
  let records: PiThreadRecord[] = emptyStore();
  return {
    async list() {
      return [...records].sort((left, right) => right.updatedAt - left.updatedAt);
    },
    async get(id) {
      return records.find((record) => record.id === id) ?? null;
    },
    async upsert(record) {
      records = [record, ...records.filter((entry) => entry.id !== record.id)];
      return record;
    },
    async touch(id, patch) {
      const index = records.findIndex((entry) => entry.id === id);
      if (index < 0) return;
      records[index] = { ...records[index], ...patch, updatedAt: patch.updatedAt ?? now() };
    },
  };
}

function asPiThreadRecord(value: unknown): PiThreadRecord | null {
  const record = asObject(value);
  if (!record) return null;
  const id = asTrimmedString(record.id);
  const sessionId = asTrimmedString(record.sessionId) || (id ? piSessionIdForThread(id) : "");
  const cwd = asTrimmedString(record.cwd);
  if (!id || !sessionId || !cwd) return null;
  const createdAt = asNumber(record.createdAt) ?? 0;
  return {
    id,
    sessionId,
    cwd,
    title: asTrimmedString(record.title) || "Pi task",
    provider: asTrimmedString(record.provider) || "",
    modelId: asTrimmedString(record.modelId) || "",
    model: asTrimmedString(record.model) || "",
    thinkingLevel: asTrimmedString(record.thinkingLevel) || "",
    createdAt,
    updatedAt: asNumber(record.updatedAt) ?? createdAt,
  };
}

/* -------------------------------------------------------------------------- */
/* Event translation                                                          */
/* -------------------------------------------------------------------------- */

interface ToolState {
  itemId: string;
  type: string;
  name: string;
  text: string;
  command?: string;
  path?: string;
  output: string;
  isError: boolean;
}

interface TurnState {
  id: string;
  text: Map<number, { id: string; text: string }>;
  thinking: Map<number, { id: string; text: string }>;
  tools: Map<string, ToolState>;
  usage: { input: number; output: number; total: number; cacheRead: number };
  startedAt: number;
  /** Set when a run reported a failure; a later clean run clears it. */
  failure: string | null;
}

export interface PiTranslator {
  beginTurn(turnId?: string): string;
  currentTurn(): string | null;
  streaming(): boolean;
  handleEvent(event: JsonObject): void;
  finishTurn(reason?: "completed" | "aborted" | "error", detail?: string): void;
}

/** Maps Pi's event stream onto the item/turn notifications the phone renders. */
export function createPiTranslator(options: {
  threadId: string;
  notify: (method: string, params: JsonObject) => void;
  now: () => number;
  contextWindow?: () => number | null;
}): PiTranslator {
  const { threadId, notify } = options;
  let counter = 0;
  let turn: TurnState | null = null;
  let isStreaming = false;
  // Set after a turn closes so late events from an aborted run cannot open a
  // phantom turn; the next beginTurn (or a fresh agent_start) clears it.
  let suspended = false;

  const newTurn = (id?: string): TurnState => {
    counter += 1;
    return {
      id: id ?? `${threadId}-turn-${counter}`,
      text: new Map(),
      thinking: new Map(),
      tools: new Map(),
      usage: { input: 0, output: 0, total: 0, cacheRead: 0 },
      startedAt: options.now(),
      failure: null,
    };
  };

  const ensureTurn = (): TurnState | null => {
    if (turn) return turn;
    if (suspended) return null;
    turn = newTurn();
    notifyStatus("active");
    return turn;
  };

  const notifyStatus = (type: string): void => {
    notify("thread/status/changed", { threadId, status: { type } });
  };

  const itemId = (state: TurnState, prefix: string, key: string | number): string =>
    `${state.id}-${prefix}${String(key)}`;

  const emitUsage = (state: TurnState): void => {
    if (!state.usage.total) return;
    const contextWindow = options.contextWindow?.() ?? null;
    notify("thread/tokenUsage/updated", {
      threadId,
      turnId: state.id,
      usage: {
        tokensUsed: state.usage.total,
        totalTokens: state.usage.total,
        inputTokens: state.usage.input,
        outputTokens: state.usage.output,
        ...(contextWindow ? { contextWindow, tokenLimit: contextWindow } : {}),
      },
    });
  };

  const handleText = (state: TurnState, payload: JsonObject, kind: "text" | "thinking"): void => {
    const index = asNumber(payload.contentIndex) ?? 0;
    const bucket = kind === "text" ? state.text : state.thinking;
    if (payload.type === `${kind}_start`) {
      const id = itemId(state, kind === "text" ? "t" : "r", index);
      bucket.set(index, { id, text: "" });
      notify("item/started", {
        threadId,
        turnId: state.id,
        item: { id, type: kind === "text" ? "agentMessage" : "reasoning", text: "" },
      });
      return;
    }
    const entry = bucket.get(index);
    if (!entry) return;
    if (payload.type === `${kind}_delta`) {
      const delta = asString(payload.delta);
      if (!delta) return;
      entry.text += delta;
      const method = kind === "text" ? "item/agentMessage/delta" : "item/reasoning/textDelta";
      notify(method, { threadId, turnId: state.id, itemId: entry.id, delta });
      return;
    }
    const text = asString(payload.content) ?? entry.text;
    entry.text = text;
    notify("item/completed", {
      threadId,
      turnId: state.id,
      item: { id: entry.id, type: kind === "text" ? "agentMessage" : "reasoning", text },
    });
  };

  const handleToolStart = (state: TurnState, event: JsonObject): void => {
    const toolCallId = asTrimmedString(event.toolCallId) || `call-${state.tools.size + 1}`;
    const toolName = asTrimmedString(event.toolName) || "tool";
    const args = asObject(event.args) ?? {};
    const described = describePiTool(toolName, args);
    const entry: ToolState = {
      itemId: itemId(state, "tool", toolCallId),
      type: described.type,
      name: toolName,
      text: described.text,
      command: described.command,
      path: described.path,
      output: "",
      isError: false,
    };
    state.tools.set(toolCallId, entry);
    notify("item/started", {
      threadId,
      turnId: state.id,
      item: {
        id: entry.itemId,
        type: entry.type,
        text: entry.text,
        name: entry.name,
        ...(entry.command ? { command: entry.command } : {}),
        ...(entry.path ? { path: entry.path } : {}),
      },
    });
  };

  const handleToolEnd = (state: TurnState, event: JsonObject): void => {
    const toolCallId = asTrimmedString(event.toolCallId) || "";
    const entry = toolCallId ? state.tools.get(toolCallId) : undefined;
    if (!entry) return;
    const output = toolResultText(event.result);
    const isError = event.isError === true;
    // Pi's bash tool reports the exit code inside `structuredContent`;
    // `details` is the older shape and still shows up from custom tools.
    const structured = asObject(asObject(event.result)?.structuredContent);
    const exitCode =
      asNumber(structured?.exit_code) ??
      asNumber(structured?.exitCode) ??
      asNumber(asObject(asObject(event.result)?.details)?.exitCode);
    const deltaMethod = entry.type === "commandExecution"
      ? "item/commandExecution/outputDelta"
      : entry.type === "fileChange"
        ? "item/fileChange/outputDelta"
        : "item/toolCall/outputDelta";
    if (output) {
      notify(deltaMethod, { threadId, turnId: state.id, itemId: entry.itemId, delta: output });
    }
    notify("item/completed", {
      threadId,
      turnId: state.id,
      item: {
        id: entry.itemId,
        type: entry.type,
        text: entry.text,
        name: entry.name,
        ...(entry.command ? { command: entry.command } : {}),
        ...(entry.path ? { path: entry.path } : {}),
        ...(exitCode !== null ? { exitCode } : {}),
        ...(isError ? { isError: true } : {}),
      },
    });
    state.tools.delete(toolCallId);
    emitUsage(state);
  };

  return {
    beginTurn(turnId) {
      if (turn) finish("completed");
      suspended = false;
      turn = newTurn(turnId);
      isStreaming = true;
      notifyStatus("active");
      return turn.id;
    },
    currentTurn: () => (turn ? turn.id : null),
    streaming: () => isStreaming,
    handleEvent(event) {
      const type = asString(event.type);
      const state = (): TurnState | null => (turn ?? null);
      switch (type) {
        case "agent_start":
          suspended = false;
          notifyStatus("active");
          return;
        case "turn_start":
        case "message_start": {
          ensureTurn();
          return;
        }
        case "message_update": {
          const payload = asObject(event.assistantMessageEvent);
          if (!payload) return;
          const kind = asString(payload.type);
          const current = ensureTurn();
          if (!current) return;
          if (kind.startsWith("text_")) handleText(current, payload, "text");
          else if (kind.startsWith("thinking_")) handleText(current, payload, "thinking");
          else if (kind === "toolcall_end") {
            // The tool item itself is created by tool_execution_start, which
            // carries the parsed arguments.
            const call = asObject(payload.toolCall);
            const id = asTrimmedString(call?.id);
            if (id) current.tools.set(id, {
              itemId: itemId(current, "tool", id),
              type: "toolCall",
              name: asTrimmedString(call?.name) || "tool",
              text: asTrimmedString(call?.name) || "tool",
              output: "",
              isError: false,
            });
          }
          return;
        }
        case "tool_execution_start": {
          const current = ensureTurn();
          if (current) handleToolStart(current, event);
          return;
        }
        case "tool_execution_end": {
          const current = state();
          if (current) handleToolEnd(current, event);
          return;
        }
        case "turn_end": {
          const current = state();
          if (!current) return;
          const message = asObject(event.message);
          const usage = asObject(message?.usage);
          if (usage) {
            current.usage.input += asNumber(usage.input) ?? 0;
            current.usage.output += asNumber(usage.output) ?? 0;
            current.usage.cacheRead += asNumber(usage.cacheRead) ?? 0;
            const total = asNumber(usage.totalTokens) ?? (current.usage.input + current.usage.output);
            current.usage.total = Math.max(current.usage.total, total);
          }
          // A run that ended in `error` still settles normally, so the failure is
          // remembered here and reported when the agent settles (a retry may clear
          // it before then).
          const stop = asString(message?.stopReason);
          const errorMessage = asTrimmedString(message?.errorMessage);
          current.failure = stop === "error" || errorMessage
            ? errorMessage || "pi ended the turn with an error"
            : null;
          emitUsage(current);
          return;
        }
        case "agent_end":
          // One low-level run ended; retries, compaction, steering or a queued
          // follow-up can still follow, so the turn stays open until settlement.
          return;
        case "agent_settled": {
          if (!turn) {
            notifyStatus("idle");
            return;
          }
          const failure = turn.failure;
          finish(failure ? "error" : event.aborted === true ? "aborted" : "completed", failure ?? undefined);
          return;
        }
        case "session_info_changed": {
          const name = asTrimmedString(event.name);
          if (name) notify("thread/name/updated", { threadId, name });
          return;
        }
        default:
          return;
      }
    },
    finishTurn(reason = "completed", detail) {
      finish(reason, detail);
    },
  };

  function finish(reason: "completed" | "aborted" | "error", detail?: string): void {
    const current = turn;
    turn = null;
    isStreaming = false;
    suspended = true;
    if (current) {
      notify(reason === "error" ? "turn/failed" : "turn/completed", {
        threadId,
        turn: { id: current.id },
        // Alerts and the push dedupe read `error.message`; `detail` alone is
        // invisible to them.
        ...(detail ? { error: { message: detail } } : {}),
        ...(reason === "aborted" ? { reason: "aborted" } : {}),
      });
    }
    notifyStatus("idle");
  }
}

/** Coarse tool → Codex item-kind mapping; args fill in command/path. */
export function describePiTool(toolName: string, args: JsonObject): {
  type: string;
  text: string;
  command?: string;
  path?: string;
} {
  const name = toolName.toLowerCase();
  if (name.includes("bash") || name.includes("shell") || name.includes("exec")) {
    const command = asTrimmedString(args.command) || asTrimmedString(args.cmd) || "";
    return { type: "commandExecution", text: command || toolName, ...(command ? { command } : {}) };
  }
  if (name.includes("edit") || name.includes("write") || name.includes("patch")) {
    const path = asTrimmedString(args.path) || asTrimmedString(args.file_path) || "";
    return { type: "fileChange", text: path || toolName, ...(path ? { path } : {}) };
  }
  return { type: "toolCall", text: toolName };
}

/** Pi tool results are content blocks; keep the text and drop the noise. */
export function toolResultText(result: unknown): string {
  const record = asObject(result);
  if (!record) return "";
  const parts: string[] = [];
  for (const entry of asArray(record.content) ?? []) {
    const block = asObject(entry);
    const text = block ? asTrimmedString(block.text) : null;
    if (text) parts.push(text);
  }
  if (parts.length) return parts.join("\n\n");
  const direct = asTrimmedString(record.text) || asTrimmedString(record.output);
  if (direct) return direct;
  return "";
}

/* -------------------------------------------------------------------------- */
/* History                                                                    */
/* -------------------------------------------------------------------------- */

interface HistoryTurn {
  turn: JsonObject;
  items: JsonObject[];
  order: string[];
}

/** Converts Pi's message log into Codex-shaped turns for `thread/read`. */
export function buildPiTurns(value: JsonValue | undefined): JsonObject[] {
  const record = asObject(value) ?? {};
  const messages = asArray(record.messages) ?? asArray(value) ?? [];
  const turns: HistoryTurn[] = [];
  let current: HistoryTurn | null = null;
  let counter = 0;

  const openTurn = (): HistoryTurn => {
    counter += 1;
    // The row and the working list must share one array; the phone reads
    // `turn.items`, so a copy here would ship empty turns.
    const items: JsonObject[] = [];
    current = { turn: { id: `history-turn-${counter}`, items }, items, order: [] };
    turns.push(current);
    return current;
  };

  const pushItem = (turn: HistoryTurn, item: JsonObject): void => {
    const id = asString(item.id);
    if (id && turn.order.includes(id)) {
      const index = turn.order.indexOf(id);
      const existing = turn.items[index];
      // A tool result refines the call it answers; it never overwrites the kind
      // or the command/path the call already carried.
      turn.items[index] = {
        ...existing,
        ...item,
        type: existing.type ?? item.type,
        ...(existing.command ? { command: existing.command } : {}),
        ...(existing.path ? { path: existing.path } : {}),
      };
      return;
    }
    if (id) turn.order.push(id);
    turn.items.push(item);
  };

  for (let index = 0; index < messages.length; index += 1) {
    const message = asObject(messages[index]);
    if (!message) continue;
    const role = asString(message.role);
    if (role === "user") {
      const turn = openTurn();
      const text = messageText(message.content) || asTrimmedString(message.text) || "";
      pushItem(turn, { id: `history-user-${index}`, type: "userMessage", role: "user", text });
      continue;
    }
    if (role === "assistant") {
      const turn = current ?? openTurn();
      if (typeof message.content === "string") {
        pushItem(turn, {
          id: `history-assistant-${index}`,
          type: "agentMessage",
          role: "assistant",
          text: message.content,
        });
        continue;
      }
      const blocks = asArray(message.content) ?? [];
      for (const entry of blocks) {
        const block = asObject(entry);
        if (!block) continue;
        const kind = asString(block.type);
        if (kind === "text") {
          const text = asTrimmedString(block.text);
          if (text) pushItem(turn, { id: `history-text-${index}-${turn.items.length}`, type: "agentMessage", role: "assistant", text });
        } else if (kind === "thinking") {
          const text = asTrimmedString(block.thinking) || asTrimmedString(block.text);
          if (text) pushItem(turn, { id: `history-thinking-${index}-${turn.items.length}`, type: "reasoning", text });
        } else if (kind === "toolCall" || kind === "tool_use") {
          const callId = asTrimmedString(block.id) || `history-tool-${index}-${turn.items.length}`;
          const described = describePiTool(asTrimmedString(block.name) || "tool", asObject(block.arguments) ?? {});
          pushItem(turn, {
            id: `pi-tool-${callId}`,
            type: described.type,
            text: described.text,
            name: asTrimmedString(block.name) || "tool",
            ...(described.command ? { command: described.command } : {}),
            ...(described.path ? { path: described.path } : {}),
          });
        }
      }
      continue;
    }
    if (role === "toolResult" || role === "tool") {
      const turn = current ?? openTurn();
      const callId = asTrimmedString(message.toolCallId) || `history-result-${index}`;
      const toolName = asTrimmedString(message.toolName) || "tool";
      const described = describePiTool(toolName, {});
      pushItem(turn, {
        id: `pi-tool-${callId}`,
        type: described.type,
        name: toolName,
        output: messageText(message.content),
        ...(message.isError === true ? { isError: true } : {}),
      });
    }
  }

  return turns.map((entry) => entry.turn);
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const entry of asArray(content) ?? []) {
    if (typeof entry === "string") {
      parts.push(entry);
      continue;
    }
    const block = asObject(entry);
    const text = block ? asTrimmedString(block.text) : null;
    if (text) parts.push(text);
  }
  return parts.join("\n\n");
}

/* -------------------------------------------------------------------------- */
/* Runtime                                                                    */
/* -------------------------------------------------------------------------- */

export interface PiTurnInput {
  text: string;
  images: { data: string; mimeType: string }[];
}

export interface PiRuntimeOptions {
  spawn: PiSpawn;
  store: PiThreadStore;
  now: () => number;
  notify: (method: string, params: JsonObject) => void;
  requestTimeoutMs?: number;
  diagnostics?: (line: string) => void;
  /** Working directory for the throwaway child that reads the model catalogue. */
  defaultCwd?: () => string;
}

export interface PiRuntime {
  listModels(): Promise<PiModel[]>;
  listThreads(): Promise<JsonObject[]>;
  startThread(params: JsonObject): Promise<JsonObject>;
  readThread(threadId: string): Promise<JsonObject>;
  startTurn(threadId: string, input: PiTurnInput, options?: { model?: string | null; effort?: string | null }): Promise<JsonObject>;
  steer(threadId: string, text: string): Promise<JsonObject>;
  interrupt(threadId: string): Promise<JsonObject>;
  compact(threadId: string): Promise<JsonObject>;
  rename(threadId: string, name: string): Promise<JsonObject>;
  health(): Promise<JsonObject>;
  shutdown(): Promise<void>;
}

interface PiChannel {
  threadId: string;
  sessionId: string;
  client: PiRpcClient;
  translator: PiTranslator;
  model: { provider: string; modelId: string };
}

export function createPiRuntime(options: PiRuntimeOptions): PiRuntime {
  const { store, now, notify } = options;
  const channels = new Map<string, PiChannel>();
  const models = new Map<string, PiModel>();
  let modelList: PiModel[] | null = null;

  const contextWindowFor = (channel: PiChannel | null): number | null => {
    if (!channel) return null;
    const key = `${channel.model.provider}/${channel.model.modelId}`;
    return models.get(key)?.contextWindow ?? null;
  };

  const ensureChannel = async (record: PiThreadRecord): Promise<PiChannel> => {
    const existing = channels.get(record.id);
    if (existing && existing.client.alive()) {
      // Re-insert so the eviction order stays least-recently-used.
      channels.delete(record.id);
      channels.set(record.id, existing);
      return existing;
    }

    const plan = createPiLaunchPlan({
      sessionId: record.sessionId,
      cwd: record.cwd,
      name: record.title,
      model: record.modelId || null,
      provider: record.provider || null,
    });

    let channel: PiChannel | null = null;
    let client: PiRpcClient;
    try {
      client = createPiRpcClient({
      plan,
      spawn: (launch) => {
        if (!isPortableCwd(launch.cwd)) {
          throw new PiError("pi_bad_cwd", `Cannot run Pi in ${launch.cwd}`);
        }
        return options.spawn(launch);
      },
      now,
      requestTimeoutMs: options.requestTimeoutMs,
      onDiagnostic: options.diagnostics,
      onEvent: (event) => channel?.translator.handleEvent(event),
      onExit: (reason, exit) => {
        const active = channel;
        if (!active) return;
        channels.delete(record.id);
        active.translator.finishTurn("error", reason);
      },
      });
    } catch (error) {
      // A synchronous spawn failure (no `pi` on PATH, unusable cwd) would
      // otherwise reach the phone as a bare exception.
      throw new PiError(
        "pi_unavailable",
        `Could not start pi in ${record.cwd}: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    const translator = createPiTranslator({
      threadId: record.id,
      notify,
      now,
      contextWindow: () => contextWindowFor(channel),
    });
    channel = {
      threadId: record.id,
      sessionId: record.sessionId,
      client,
      translator,
      model: { provider: record.provider, modelId: record.modelId },
    };
    channels.set(record.id, channel);

    // get_state doubles as the availability probe: a missing `pi` binary shows
    // up here, before the phone ever sees the thread.
    try {
      const state = asObject(await client.request("get_state", {}, { timeoutMs: 30_000 }));
      const model = asObject(state?.model);
      if (model) {
        const provider = asTrimmedString(model.provider);
        const modelId = asTrimmedString(model.id);
        if (provider && modelId) {
          channel.model = { provider, modelId };
          await store.touch(record.id, { provider, modelId, model: `${provider}/${modelId}` });
        }
      }
    } catch (error) {
      channel.client.stop("pi did not answer get_state");
      channels.delete(record.id);
      throw error;
    }
    evictIdleChannels(record.id);
    return channel;
  };

  /**
   * Each Pi thread is a whole `pi` process, so idle ones are reaped once the
   * oldest live-but-idle channel overflows the cap. A streaming channel is
   * never reaped: the phone may still be watching its turn.
   */
  const evictIdleChannels = (keepId: string): void => {
    if (channels.size <= PI_MAX_CHANNELS) return;
    for (const [id, candidate] of [...channels]) {
      if (channels.size <= PI_MAX_CHANNELS) return;
      if (id === keepId || candidate.translator.streaming()) continue;
      candidate.client.stop("idle pi thread reaped");
      channels.delete(id);
    }
  };

  const requireRecord = async (threadId: string): Promise<PiThreadRecord> => {
    if (!isPiThreadId(threadId)) throw new PiError("pi_unknown_thread", `Not a Pi thread: ${threadId}`);
    const record = await store.get(threadId);
    if (!record) throw new PiError("pi_unknown_thread", `Unknown Pi thread: ${threadId}`);
    return record;
  };

  const rememberModels = (decoded: PiModel[]): void => {
    modelList = decoded;
    for (const model of decoded) {
      models.set(model.id, model);
      models.set(`${model.provider}/${model.modelId}`, model);
    }
  };

  const refreshModels = async (channel: PiChannel): Promise<PiModel[]> => {
    const value = await channel.client.request("get_available_models", {});
    const decoded = decodePiModels(value);
    rememberModels(decoded);
    return decoded;
  };

  const threadRow = (record: PiThreadRecord): JsonObject => {
    const channel = channels.get(record.id);
    const active = Boolean(channel && channel.client.alive() && channel.translator.streaming());
    return {
      id: record.id,
      title: record.title,
      name: record.title,
      preview: record.cwd,
      cwd: record.cwd,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      status: { type: active ? "active" : "idle" },
      source: "pi",
      runtimeProvider: "pi",
      modelProvider: record.model,
    };
  };

  return {
    async listModels() {
      if (modelList) return modelList;
      const records = await store.list();
      const first = records[0];
      if (first) return await refreshModels(await ensureChannel(first));
      // No Pi task yet: read the catalogue from a throwaway child, so the picker
      // can offer models before the first task exists.
      const client = createPiRpcClient({
        plan: createPiLaunchPlan({
          sessionId: `pi-${randomId(20).toLowerCase()}`,
          cwd: options.defaultCwd?.() ?? "",
        }),
        spawn: options.spawn,
        now,
        requestTimeoutMs: options.requestTimeoutMs,
        onDiagnostic: options.diagnostics,
      });
      try {
        const decoded = decodePiModels(
          await client.request("get_available_models", {}, { timeoutMs: 30_000 })
        );
        rememberModels(decoded);
        return decoded;
      } finally {
        client.stop("model probe finished");
      }
    },

    async listThreads() {
      const records = await store.list();
      return records.map(threadRow);
    },

    async startThread(params) {
      const cwd = asTrimmedString(params.cwd);
      if (!cwd) throw new PiError("pi_bad_cwd", "A Pi task needs a working directory");
      const title = asTrimmedString(params.title) || "Pi task";
      const carried = parsePiModelId(params.model);
      const sessionId = `pi-${randomId(20).toLowerCase()}`;
      const timestamp = now();
      const record: PiThreadRecord = {
        id: `${PI_THREAD_PREFIX}${sessionId}`,
        sessionId,
        cwd,
        title,
        provider: carried?.provider ?? "",
        modelId: carried?.modelId ?? "",
        model: carried ? `${carried.provider}/${carried.modelId}` : "",
        thinkingLevel: normalizePiThinkingLevel(params.effort) ?? "",
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      await store.upsert(record);
      const channel = await ensureChannel(record);
      // The catalogue does not change between threads, so the first child is enough.
      if (!modelList) await refreshModels(channel).catch(() => []);
      const level = normalizePiThinkingLevel(params.effort);
      if (level) await channel.client.request("set_thinking_level", { level }).catch(() => null);
      const saved = (await store.get(record.id)) ?? record;
      return { thread: threadRow(saved), model: saved.model || null };
    },

    async readThread(threadId) {
      const record = await requireRecord(threadId);
      const channel = await ensureChannel(record);
      const messages = await channel.client.request("get_messages", {});
      const turns = buildPiTurns(messages);
      const state = asObject(await channel.client.request("get_state", {}).catch(() => null));
      const level = normalizePiThinkingLevel(state?.thinkingLevel);
      if (level) await store.touch(record.id, { thinkingLevel: level });
      const saved = (await store.get(record.id)) ?? record;
      return { thread: threadRow(saved), turns };
    },

    async startTurn(threadId, input, turnOptions) {
      const record = await requireRecord(threadId);
      const channel = await ensureChannel(record);
      const carried = parsePiModelId(turnOptions?.model);
      if (carried) {
        await channel.client.request("set_model", { provider: carried.provider, modelId: carried.modelId });
        channel.model = { provider: carried.provider, modelId: carried.modelId };
        await store.touch(record.id, {
          provider: carried.provider,
          modelId: carried.modelId,
          model: `${carried.provider}/${carried.modelId}`,
        });
      }
      const level = normalizePiThinkingLevel(turnOptions?.effort);
      if (level) {
        await channel.client.request("set_thinking_level", { level }).catch(() => null);
        await store.touch(record.id, { thinkingLevel: level });
      }
      const turnId = channel.translator.beginTurn();
      const frame: JsonObject = { message: input.text };
      if (input.images.length) {
        frame.images = input.images.map((image) => ({
          type: "image",
          data: image.data,
          mimeType: image.mimeType,
        }));
      }
      let accepted: JsonValue = null;
      try {
        accepted = await channel.client.request("prompt", frame, { timeoutMs: PI_PROMPT_TIMEOUT_MS });
      } catch (error) {
        if (isStreamingRejection(error)) {
          accepted = await channel.client.request("prompt", { ...frame, streamingBehavior: "steer" });
        } else {
          channel.translator.finishTurn("error", error instanceof Error ? error.message : String(error));
          throw error;
        }
      }
      // `handled` means an extension command consumed the prompt, so no run will
      // ever start and `agent_settled` will never arrive: close the turn here.
      if (asString(asObject(accepted)?.disposition) === "handled") {
        channel.translator.finishTurn("completed");
      }
      await store.touch(record.id, { updatedAt: now() });
      return { turn: { id: turnId } };
    },

    async steer(threadId, text) {
      const record = await requireRecord(threadId);
      const channel = await ensureChannel(record);
      const message = asTrimmedString(text) ?? "";
      if (!message) throw new PiError("pi_bad_prompt", "Nothing to steer with");
      await channel.client.request("prompt", { message, streamingBehavior: "steer" });
      return { ok: true };
    },

    async interrupt(threadId) {
      const record = await requireRecord(threadId);
      const channel = channels.get(record.id);
      if (!channel || !channel.client.alive()) return { ok: true };
      await channel.client.request("abort", {}).catch(() => null);
      channel.translator.finishTurn("aborted");
      return { ok: true };
    },

    async compact(threadId) {
      const record = await requireRecord(threadId);
      const channel = await ensureChannel(record);
      await channel.client.request("compact", {}, { timeoutMs: 120_000 });
      return { ok: true };
    },

    async rename(threadId, name) {
      const record = await requireRecord(threadId);
      const clean = asTrimmedString(name);
      if (!clean) return { ok: true };
      await store.touch(record.id, { title: clean });
      notify("thread/name/updated", { threadId: record.id, name: clean });
      return { ok: true };
    },

    async health() {
      return {
        ok: true,
        active: [...channels.values()].filter((channel) => channel.client.alive()).length,
        threads: (await store.list()).length,
        models: modelList?.length ?? 0,
      };
    },

    async shutdown() {
      for (const channel of channels.values()) {
        channel.client.stop("bridge shutting down");
      }
      channels.clear();
    },
  };
}

function isStreamingRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return message.includes("streaming") && (message.includes("behavior") || message.includes("already"));
}

function isPortableCwd(cwd: string): boolean {
  return Boolean(asTrimmedString(cwd));
}

/* -------------------------------------------------------------------------- */
/* Handler                                                                    */
/* -------------------------------------------------------------------------- */

export interface PiHandlerOptions {
  /** Codex request path, used to merge Codex and Pi threads in one list. */
  codexRequest?: (method: string, params?: JsonObject, options?: { timeoutMs?: number }) => Promise<JsonValue>;
  methods?: readonly string[];
}

function readParams(request: BridgeRpcRequest): JsonObject {
  return asObject(request.params) ?? {};
}

function sendError(
  request: BridgeRpcRequest,
  send: (text: string) => void,
  errorCode: string,
  message: string,
): void {
  send(buildErrorResponse(request.id, { code: -32000, message, data: { errorCode } }));
}

/** Routes Pi methods plus every thread/turn call addressed to a `pi:` thread. */
export function createPiHandler(runtime: PiRuntime, options: PiHandlerOptions = {}): BridgeHandler {
  const localMethods = new Set<string>([...(options.methods ?? PI_LOCAL_METHODS)]);
  return (request, context) => {
    const method = request.method ?? "";
    if (!method) return false;
    if (!localMethods.has(method) && !PI_THREAD_METHODS.has(method)) return false;

    const params = readParams(request);
    const threadId = asTrimmedString(params.threadId);
    // thread/start is claimed only for the Pi runtime; Codex and OpenCode keep
    // going through the app-server.
    if (method === "thread/start" && asTrimmedString(params.runtimeProvider) !== "pi") return false;
    if (method === "thread/list" && asTrimmedString(params.runtimeProvider) && asTrimmedString(params.runtimeProvider) !== "pi") {
      return false;
    }
    if (
      method !== "thread/start" &&
      method !== "thread/list" &&
      !localMethods.has(method) &&
      !isPiThreadId(threadId)
    ) {
      return false;
    }
    if (request.id === undefined) return true;

    const work = (async () => {
      switch (method) {
        case PI_MODELS_METHOD:
        case "pi/models":
          return { models: await runtime.listModels() };
        case PI_HEALTH_METHOD:
          return await runtime.health();
        case "thread/start":
          return await runtime.startThread(params);
        case "thread/read":
          return await runtime.readThread(threadId ?? "");
        case "thread/list": {
          // The bridge hands each handler its own Codex channel; prefer it over
          // the one baked into options so Codex tasks keep appearing in the list.
          const codexRequest =
            options.codexRequest ?? (context.codexRequest as PiHandlerOptions["codexRequest"]);
          return await mergeThreadLists(runtime, { ...options, codexRequest }, params);
        }
        case "thread/name/set":
          return await runtime.rename(threadId ?? "", asTrimmedString(params.name) ?? "");
        case "thread/compact/start":
          return await runtime.compact(threadId ?? "");
        case "turn/start": {
          const input = asArray(params.input) ?? [];
          const texts: string[] = [];
          const images: { data: string; mimeType: string }[] = [];
          for (const entry of input) {
            const block = asObject(entry);
            if (!block) continue;
            const text = asTrimmedString(block.text);
            if (text) texts.push(text);
            const url = asTrimmedString(block.url);
            const parsed = url ? parseDataUrl(url) : null;
            if (parsed) images.push(parsed);
          }
          return await runtime.startTurn(threadId ?? "", { text: texts.join("\n"), images }, {
            model: asTrimmedString(params.model),
            effort: asTrimmedString(params.effort),
          });
        }
        case "turn/steer": {
          const input = asArray(params.input) ?? [];
          const texts: string[] = [];
          for (const entry of input) {
            const block = asObject(entry);
            const text = block ? asTrimmedString(block.text) : null;
            if (text) texts.push(text);
          }
          return await runtime.steer(threadId ?? "", texts.join("\n"));
        }
        case "turn/interrupt":
          return await runtime.interrupt(threadId ?? "");
        default:
          throw new PiError("pi_unknown_method", `Pi does not implement ${method}`);
      }
    })();

    const reply = work
      .then((result) => context.send(JSON.stringify({ id: request.id, result: result ?? null })))
      .catch((error) => {
        const described = describePiError(error);
        sendError(request, context.send, described.errorCode, described.message);
      });
    context.track?.(reply);
    return true;
  };
}

/** Merges Pi rows into the Codex thread list, newest first. */
async function mergeThreadLists(
  runtime: PiRuntime,
  options: PiHandlerOptions,
  params: JsonObject,
): Promise<JsonValue> {
  const piRows = await runtime.listThreads();
  const wantsOnlyPi = asTrimmedString(params.runtimeProvider) === "pi";
  if (wantsOnlyPi) return { data: piRows };
  let codexResult: JsonObject = {};
  if (options.codexRequest) {
    try {
      const value = await options.codexRequest("thread/list", params, { timeoutMs: 10_000 });
      codexResult = asObject(value) ?? {};
    } catch {
      codexResult = {};
    }
  }
  const codexRows = asArray(codexResult.data) ?? asArray(codexResult.threads) ?? [];
  const merged = [...piRows, ...codexRows].sort((left, right) => {
    const a = asNumber(asObject(left)?.updatedAt) ?? 0;
    const b = asNumber(asObject(right)?.updatedAt) ?? 0;
    return b - a;
  });
  return { ...codexResult, data: merged };
}

function describePiError(error: unknown): { errorCode: string; message: string } {
  if (error instanceof PiError) return { errorCode: error.errorCode, message: error.userMessage };
  const message = error instanceof Error ? error.message : String(error);
  return { errorCode: "pi_error", message };
}

function parseDataUrl(url: string): { data: string; mimeType: string } | null {
  if (!url.startsWith("data:")) return null;
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  const header = url.slice(5, comma);
  const mimeType = header.split(";")[0] || "image/png";
  const data = url.slice(comma + 1);
  if (!data) return null;
  return { data, mimeType };
}
