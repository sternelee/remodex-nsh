// OpenCode runtime (`opencode/*` and `opencode:` threads).
//
// A second agent runtime: Remodex can drive OpenCode instead of Codex. The bridge
// owns the server lifecycle (`opencode serve` on loopback) and shapes OpenCode's
// REST payloads into the same thread/turn vocabulary the phone already speaks.

import type { JsonObject, JsonValue } from "../core/json";
import { asArray, asObject, asTrimmedString, isJsonObject } from "../core/json";

export const OPENCODE_THREAD_PREFIX = "opencode:";
export const OPENCODE_SERVER_HOST = "127.0.0.1";
export const OPENCODE_START_TIMEOUT_MS = 15_000;
/** The shipping iPhone app asks for `remodex/opencode/models`; `opencode/models` is the alias. */
export const OPENCODE_MODELS_METHOD = "remodex/opencode/models";
export const OPENCODE_METHODS = [OPENCODE_MODELS_METHOD, "opencode/models", "opencode/health"];

export interface OpencodeServer {
  baseUrl: string;
  close(): Promise<void> | void;
}

export interface OpencodeRuntimeOptions {
  startServer(): Promise<OpencodeServer>;
  request(input: {
    url: string;
    method: "GET" | "POST";
    body?: JsonValue;
    timeoutMs?: number;
  }): Promise<{ status: number; body: JsonValue }>;
  now?: () => number;
}

export interface OpencodeModel {
  id: string;
  providerId: string;
  modelId: string;
  name: string;
}

export class OpencodeError extends Error {
  readonly errorCode: string;
  readonly userMessage: string;
  constructor(errorCode: string, userMessage: string) {
    super(userMessage);
    this.errorCode = errorCode;
    this.userMessage = userMessage;
  }
}

export function isOpencodeThreadId(value: unknown): boolean {
  return typeof value === "string" && value.trim().startsWith(OPENCODE_THREAD_PREFIX);
}

export function toOpencodeSessionId(threadId: string): string {
  return threadId.trim().slice(OPENCODE_THREAD_PREFIX.length);
}

export function toOpencodeThreadId(sessionId: string): string {
  return `${OPENCODE_THREAD_PREFIX}${sessionId}`;
}

/** `provider/model` with the model id stripped of its provider prefix. */
export function parseModelId(value: string): { providerId: string; modelId: string } | null {
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  return { providerId: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
}

export function flattenModels(value: JsonValue): OpencodeModel[] {
  const payload = asObject(value) ?? {};
  const providers = asArray(payload.providers) ?? asArray(payload.all) ?? [];
  const models: OpencodeModel[] = [];
  for (const entry of providers) {
    const provider = asObject(entry);
    if (!provider) continue;
    const providerId = asTrimmedString(provider.id) || asTrimmedString(provider.providerID);
    if (!providerId) continue;
    const providerModels = asObject(provider.models) ?? {};
    for (const [modelKey, rawModel] of Object.entries(providerModels)) {
      const model = asObject(rawModel) ?? {};
      const modelId = asTrimmedString(model.id) || modelKey;
      if (!modelId) continue;
      models.push({
        id: `${providerId}/${modelId}`,
        providerId,
        modelId,
        name: asTrimmedString(model.name) || modelId,
      });
    }
  }
  return models.sort((left, right) => left.id.localeCompare(right.id));
}

export interface OpencodeThread {
  id: string;
  title: string | null;
  cwd: string | null;
  updatedAt: number | null;
  createdAt: number | null;
  runtime: "opencode";
}

export function sessionToThread(value: JsonValue): OpencodeThread | null {
  const session = asObject(value);
  if (!session) return null;
  const sessionId = asTrimmedString(session.id);
  if (!sessionId) return null;
  const time = asObject(session.time) ?? {};
  const created = typeof time.created === "number" ? time.created : null;
  const updated = typeof time.updated === "number" ? time.updated : created;
  return {
    id: toOpencodeThreadId(sessionId),
    title: asTrimmedString(session.title) || null,
    cwd: asTrimmedString(session.directory) || asTrimmedString(session.path) || null,
    updatedAt: updated,
    createdAt: created,
    runtime: "opencode",
  };
}

export function listSessionsToThreads(value: JsonValue): OpencodeThread[] {
  const list = asArray(value) ?? asArray(asObject(value)?.sessions) ?? [];
  const threads: OpencodeThread[] = [];
  for (const entry of list) {
    const thread = sessionToThread(entry);
    if (thread) threads.push(thread);
  }
  return threads.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
}

export interface OpencodeRuntime {
  listModels(): Promise<OpencodeModel[]>;
  listThreads(): Promise<OpencodeThread[]>;
  readThread(threadId: string): Promise<JsonObject>;
  startTurn(threadId: string, text: string, model?: string): Promise<JsonObject>;
  health(): Promise<JsonObject>;
  shutdown(): Promise<void>;
}

export function createOpencodeRuntime(options: OpencodeRuntimeOptions): OpencodeRuntime {
  const now = options.now ?? (() => Date.now());
  let server: OpencodeServer | null = null;
  let starting: Promise<OpencodeServer> | null = null;

  async function ensureServer(): Promise<OpencodeServer> {
    if (server) return server;
    if (!starting) {
      starting = options
        .startServer()
        .then((started) => {
          server = started;
          return started;
        })
        .finally(() => {
          starting = null;
        });
    }
    return await starting;
  }

  async function call(
    path: string,
    init: { method: "GET" | "POST"; body?: JsonValue; timeoutMs?: number } = { method: "GET" }
  ): Promise<JsonValue> {
    const active = await ensureServer().catch(() => {
      throw new OpencodeError(
        "opencode_unavailable",
        "OpenCode is not available on this Mac. Install it with `npm install -g opencode-ai`."
      );
    });
    let response: { status: number; body: JsonValue };
    try {
      response = await options.request({ url: `${active.baseUrl}${path}`, ...init });
    } catch {
      // A dead or restarted server must not poison the next request.
      server = null;
      throw new OpencodeError("opencode_unavailable", "Lost the connection to the OpenCode runtime.");
    }
    if (response.status < 200 || response.status >= 300) {
      const body = asObject(response.body) ?? {};
      const message =
        asTrimmedString(body.message) || asTrimmedString(body.error) || `OpenCode returned status ${response.status}.`;
      throw new OpencodeError("opencode_request_failed", message);
    }
    return response.body;
  }

  return {
    async listModels() {
      return flattenModels(await call("/config/providers"));
    },
    async listThreads() {
      return listSessionsToThreads(await call("/session"));
    },
    async readThread(threadId) {
      const sessionId = toOpencodeSessionId(threadId);
      const messages = await call(`/session/${encodeURIComponent(sessionId)}/message`);
      const list = asArray(messages) ?? [];
      const items: JsonValue[] = [];
      for (const entry of list) {
        const message = asObject(entry);
        if (!message) continue;
        const info = asObject(message.info) ?? message;
        const role = asTrimmedString(info.role) || "assistant";
        const parts = asArray(message.parts) ?? asArray(info.parts) ?? [];
        const texts: string[] = [];
        for (const part of parts) {
          const record = asObject(part);
          const text = record ? asTrimmedString(record.text) : null;
          if (text) texts.push(text);
        }
        items.push({
          id: asTrimmedString(info.id) || null,
          type: role === "user" ? "userMessage" : "agentMessage",
          role,
          text: texts.join("\n\n"),
          createdAt: typeof info.time === "object" ? (asObject(info.time)?.created ?? null) : null,
        });
      }
      const session = asObject(await call(`/session/${encodeURIComponent(sessionId)}`)) ?? {};
      const thread = sessionToThread(session);
      return {
        thread: {
          id: thread?.id ?? toOpencodeThreadId(sessionId),
          title: thread?.title ?? null,
          cwd: thread?.cwd ?? null,
          updatedAt: thread?.updatedAt ?? now(),
          runtime: "opencode",
        },
        turns: [{ id: `opencode-turn-${sessionId}`, items }],
      };
    },
    async startTurn(threadId, text, model) {
      const sessionId = toOpencodeSessionId(threadId);
      const trimmed = text.trim();
      if (!trimmed) {
        throw new OpencodeError("missing_prompt", "Nothing to send: the prompt was empty.");
      }
      const parsed = model ? parseModelId(model) : null;
      const body: JsonObject = {
        parts: [{ type: "text", text: trimmed }],
      };
      if (parsed) body.model = { providerID: parsed.providerId, modelID: parsed.modelId };
      const response = await call(`/session/${encodeURIComponent(sessionId)}/message`, {
        method: "POST",
        body,
      });
      const record = asObject(response) ?? {};
      const info = asObject(record.info) ?? record;
      const turnId = asTrimmedString(info.id) || `opencode-turn-${sessionId}-${now()}`;
      return {
        threadId: toOpencodeThreadId(sessionId),
        turnId,
        runtime: "opencode",
        status: asTrimmedString(info.role) || "assistant",
      };
    },
    async health() {
      const models = await this.listModels();
      return { ok: true, runtime: "opencode", modelCount: models.length };
    },
    async shutdown() {
      const active = server;
      server = null;
      if (active) await active.close();
    },
  };
}

export function opencodeMethodParams(params: JsonObject): JsonObject {
  return isJsonObject(params) ? params : {};
}
