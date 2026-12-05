// Thread reconstruction shared by the phone screens and (for parity) the bridge.
//
// Codex streams an event soup: `thread/read` snapshots, `item/started`,
// `item/updated`, `item/completed`, `turn/completed`, and deltas. This module turns
// that into an ordered message list the way the Swift client does — by item id,
// with a stable insertion order so streaming updates never reshuffle the list.

import type { JsonObject, JsonValue } from "../core/json";
import { asArray, asObject, asTrimmedString } from "../core/json";

/** `asArray` yields `[]` for non-arrays, so `??` chains never fall through. */
function firstNonEmptyArray(...candidates: unknown[]): JsonValue[] {
  for (const candidate of candidates) {
    const array = asArray(candidate);
    if (array.length) return array;
  }
  return [];
}

export type MessageKind =
  | "chat"
  | "thinking"
  | "toolActivity"
  | "fileChange"
  | "commandExecution"
  | "plan"
  | "userInputPrompt"
  | "autoApprovalReview"
  | "subagentAction";

export interface PlanStep {
  step: string;
  status: "pending" | "in_progress" | "completed" | string;
}

export interface ThreadMessage {
  id: string;
  threadId: string;
  role: "user" | "assistant" | "system";
  kind: MessageKind;
  text: string;
  createdAt: number | null;
  turnId: string | null;
  itemId: string | null;
  isStreaming: boolean;
  orderIndex: number;
  toolName?: string | null;
  command?: string | null;
  exitCode?: number | null;
  filePath?: string | null;
  planSteps?: PlanStep[];
  promptQuestion?: string | null;
  subagentName?: string | null;
}

export interface ThreadUsage {
  tokensUsed: number;
  tokenLimit: number;
}

export interface ThreadDiff {
  turnId: string | null;
  diff: string;
}

export interface ThreadSummary {
  id: string;
  title: string | null;
  cwd: string | null;
  updatedAt: number | null;
}

const ITEM_KIND_BY_TYPE: Record<string, MessageKind> = {
  userMessage: "chat",
  agentMessage: "chat",
  assistantMessage: "chat",
  reasoning: "thinking",
  plan: "plan",
  commandExecution: "commandExecution",
  fileChange: "fileChange",
  mcpToolCall: "toolActivity",
  toolCall: "toolActivity",
  webSearch: "toolActivity",
  userInputPrompt: "userInputPrompt",
  requestUserInput: "userInputPrompt",
  autoApprovalReview: "autoApprovalReview",
  subagentAction: "subagentAction",
  collabToolCall: "subagentAction",
};

export function messageKindForItemType(value: unknown): MessageKind | null {
  if (typeof value !== "string") return null;
  return ITEM_KIND_BY_TYPE[value] ?? null;
}

export function readPlanSteps(value: JsonValue | undefined): PlanStep[] {
  const record = asObject(value);
  const source = firstNonEmptyArray(record?.steps, record?.plan, value);
  const steps: PlanStep[] = [];
  for (const entry of source) {
    if (typeof entry === "string" && entry.trim()) {
      steps.push({ step: entry.trim(), status: "pending" });
      continue;
    }
    const step = asObject(entry);
    if (!step) continue;
    const text = asTrimmedString(step.step) || asTrimmedString(step.text) || asTrimmedString(step.title);
    if (!text) continue;
    steps.push({ step: text, status: asTrimmedString(step.status) || "pending" });
  }
  return steps;
}

function itemText(item: JsonObject): string {
  const direct = asTrimmedString(item.text);
  if (direct) return direct;
  const content = asArray(item.content);
  if (content) {
    const parts: string[] = [];
    for (const entry of content) {
      const record = asObject(entry);
      const text = record ? asTrimmedString(record.text) : null;
      if (text) parts.push(text);
    }
    if (parts.length) return parts.join("\n\n");
  }
  return (
    asTrimmedString(item.command) ||
    asTrimmedString(item.summary) ||
    asTrimmedString(item.output) ||
    asTrimmedString(item.query) ||
    ""
  );
}

function itemTimestamp(item: JsonObject): number | null {
  const candidates = [item.createdAt, item.created_at, item.timestamp, item.startedAt];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return candidate > 10_000_000_000 ? candidate : candidate * 1000;
    }
  }
  return null;
}

export interface ThreadModel {
  thread(): ThreadSummary | null;
  messages(): ThreadMessage[];
  planSteps(): PlanStep[];
  pendingPrompt(): ThreadMessage | null;
  search(query: string): ThreadMessage[];
  isStreaming(): boolean;
  usage(): ThreadUsage | null;
  diffs(): ThreadDiff[];
  applyThreadRead(value: JsonValue): void;
  applyNotification(method: string, params: JsonObject): boolean;
  applySnapshot(messages: ThreadMessage[], thread: ThreadSummary | null): void;
}

/**
 * Applies the same event vocabulary the bridge forwards. Every mutation is
 * idempotent so a replayed notification (or a reconnect snapshot) cannot double
 * a message.
 */
export function createThreadModel(threadId: string, now: () => number = () => Date.now()): ThreadModel {
  let thread: ThreadSummary | null = { id: threadId, title: null, cwd: null, updatedAt: null };
  let messages: ThreadMessage[] = [];
  let order = 0;
  let usage: ThreadUsage | null = null;
  let diffs: ThreadDiff[] = [];
  const streaming = new Set<string>();

  function upsert(next: ThreadMessage, streamingFlag = false): void {
    const index = messages.findIndex((message) => message.id === next.id);
    if (index >= 0) {
      const previous = messages[index]!;
      messages[index] = {
        ...previous,
        ...next,
        orderIndex: previous.orderIndex,
        text: next.text || previous.text,
        isStreaming: streamingFlag ? true : next.isStreaming,
      };
    } else {
      order += 1;
      messages.push({ ...next, orderIndex: order, isStreaming: streamingFlag ? true : next.isStreaming });
    }
    if (streamingFlag) streaming.add(next.id);
    else streaming.delete(next.id);
  }

  function fromItem(item: JsonObject, turnId: string | null): ThreadMessage | null {
    const kind = messageKindForItemType(item.type);
    if (!kind) return null;
    const itemId = asTrimmedString(item.id) || null;
    const role = asTrimmedString(item.role) || (kind === "chat" && item.type === "userMessage" ? "user" : "assistant");
    const planSteps = kind === "plan" ? readPlanSteps(item) : undefined;
    const text = itemText(item) || (planSteps && planSteps.length ? planSteps.map((step) => step.step).join("\n") : "");
    return {
      id: itemId ?? `${turnId ?? "turn"}:${order + 1}`,
      threadId,
      role: role === "user" ? "user" : role === "system" ? "system" : "assistant",
      kind,
      text,
      createdAt: itemTimestamp(item),
      turnId,
      itemId,
      isStreaming: false,
      orderIndex: 0,
      toolName: asTrimmedString(item.name) || asTrimmedString(item.tool) || null,
      command: asTrimmedString(item.command) || null,
      exitCode: typeof item.exitCode === "number" ? item.exitCode : null,
      filePath: asTrimmedString(item.path) || asTrimmedString(item.filePath) || null,
      planSteps,
      promptQuestion: asTrimmedString(item.question) || asTrimmedString(item.prompt) || null,
      subagentName: asTrimmedString(item.agentName) || asTrimmedString(item.subagent) || null,
    };
  }

  return {
    thread() {
      return thread;
    },
    messages() {
      return [...messages].sort((left, right) => left.orderIndex - right.orderIndex);
    },
    planSteps() {
      let steps: PlanStep[] = [];
      for (const message of messages) {
        if (message.kind === "plan" && message.planSteps && message.planSteps.length) steps = message.planSteps;
      }
      return steps;
    },
    pendingPrompt() {
      for (const message of messages) {
        if (message.kind === "userInputPrompt" && message.isStreaming) return message;
      }
      return null;
    },
    search(query) {
      const needle = query.trim().toLowerCase();
      if (!needle) return this.messages();
      return this.messages().filter((message) => message.text.toLowerCase().includes(needle));
    },
    isStreaming() {
      return streaming.size > 0;
    },
    usage() {
      return usage;
    },
    diffs() {
      return [...diffs];
    },
    applySnapshot(nextMessages, nextThread) {
      messages = [];
      order = 0;
      streaming.clear();
      for (const message of nextMessages) upsert({ ...message, isStreaming: false });
      if (nextThread) thread = nextThread;
    },
    applyThreadRead(value) {
      const payload = asObject(value) ?? {};
      const threadRecord = asObject(payload.thread) ?? payload;
      const id = asTrimmedString(threadRecord.id) || threadId;
      thread = {
        id,
        title: asTrimmedString(threadRecord.title) || asTrimmedString(threadRecord.name) || null,
        cwd: asTrimmedString(threadRecord.cwd) || null,
        updatedAt:
          typeof threadRecord.updatedAt === "number" ? threadRecord.updatedAt : (thread?.updatedAt ?? null),
      };
      messages = [];
      order = 0;
      streaming.clear();
      diffs = [];
      const turns = firstNonEmptyArray(payload.turns, threadRecord.turns);
      for (const entry of turns) {
        const turn = asObject(entry);
        if (!turn) continue;
        const turnId = asTrimmedString(turn.id) || null;
        for (const rawItem of firstNonEmptyArray(turn.items, turn.content)) {
          const item = asObject(rawItem);
          if (!item) continue;
          const message = fromItem(item, turnId);
          if (message) upsert(message);
        }
      }
    },
    applyNotification(method, params): boolean {
      const turnId = asTrimmedString(params.turnId) || asTrimmedString(asObject(params.turn)?.id) || null;
      const item = asObject(params.item) ?? params;
      switch (method) {
        case "item/started":
        case "item/updated": {
          const message = fromItem(item, turnId);
          if (!message) return false;
          upsert(message, method === "item/updated");
          return true;
        }
        case "item/completed": {
          const message = fromItem(item, turnId);
          if (!message) return false;
          upsert({ ...message, isStreaming: false }, false);
          return true;
        }
        case "turn/plan/updated": {
          const steps = readPlanSteps(params.plan ?? params);
          if (!steps.length) return false;
          const id = `${turnId ?? "turn"}:plan`;
          upsert({
            id,
            threadId,
            role: "assistant",
            kind: "plan",
            text: steps.map((step) => step.step).join("\n"),
            createdAt: now(),
            turnId,
            itemId: null,
            isStreaming: false,
            orderIndex: 0,
            planSteps: steps,
          });
          return true;
        }
        case "item/tool/requestUserInput":
        case "tool/requestUserInput": {
          const question = asTrimmedString(params.question) || asTrimmedString(asObject(params.prompt)?.question) || "";
          if (!question) return false;
          const id = asTrimmedString(params.itemId) || asTrimmedString(params.requestId) || `${turnId ?? "turn"}:prompt`;
          upsert({
            id,
            threadId,
            role: "assistant",
            kind: "userInputPrompt",
            text: question,
            createdAt: now(),
            turnId,
            itemId: id,
            isStreaming: true,
            orderIndex: 0,
            promptQuestion: question,
          });
          return true;
        }
        case "turn/completed":
        case "turn/failed": {
          for (const message of messages) {
            if (message.turnId === turnId && message.isStreaming) {
              upsert({ ...message, isStreaming: false }, false);
            }
          }
          return false;
        }
        case "thread/tokenUsage/updated": {
          const record = asObject(params.usage) ?? asObject(params.tokenUsage) ?? params;
          const used = record.tokensUsed ?? record.tokens_used ?? record.totalTokens;
          const limit = record.tokenLimit ?? record.token_limit ?? record.contextWindow ?? record.modelContextWindow;
          if (typeof used !== "number" || typeof limit !== "number" || limit <= 0) return false;
          usage = { tokensUsed: Math.min(Math.max(used, 0), limit), tokenLimit: limit };
          return false;
        }
        case "turn/diff/updated": {
          const diff = asTrimmedString(params.diff) || asTrimmedString(params.unifiedDiff);
          if (!diff) return false;
          diffs = [...diffs.filter((entry) => entry.turnId !== turnId), { turnId, diff }];
          return false;
        }
        case "thread/name/updated": {
          const title = asTrimmedString(params.title);
          if (title && thread) thread = { ...thread, title };
          return false;
        }
        default:
          return false;
      }
    },
  };
}

/** Compact one-line summary used by the thread list rows. */
export function messagePreview(messages: ThreadMessage[], limit = 120): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.text.trim()) {
      const collapsed = message.text.replace(/\s+/g, " ").trim();
      return collapsed.length > limit ? `${collapsed.slice(0, limit - 1)}…` : collapsed;
    }
  }
  return "";
}
