// Bounded Activity projection: what the phone shows when it only wants "is this
// chat running, waiting on me, or done" without the whole timeline.
//
// The original bridge kept one snapshot per observed thread
// (`phodex-bridge/src/thread-activity-projector.js`), coalesced changes for a
// subscriber (`thread-activity-store.js`), and pushed `remodex/activity/updated`.
// This module is the projection half; the session owns delivery.

import { asArray, asTrimmedString, isJsonObject, type JsonObject, type JsonValue } from "../core/json";

export const ACTIVITY_SCHEMA_VERSION = 1;
export const ACTIVITY_UPDATED_METHOD = "remodex/activity/updated";
export const ACTIVITY_SOURCE = "app-server";
export const ACTIVITY_MAX_THREADS = 500;
export const ACTIVITY_MAX_INACTIVE = 200;
export const ACTIVITY_MAX_TERMINAL_TURNS = 64;
export const ACTIVITY_MAX_DISPLAY_CHARS = 160;
export const ACTIVITY_COALESCE_MS = 225;

const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/fileRead/requestApproval",
  "item/permissions/requestApproval",
]);
const USER_INPUT_METHODS = new Set([
  "item/tool/requestUserInput",
  "tool/requestUserInput",
  "mcpServer/elicitation/request",
]);
const REMOVAL_METHODS = new Set(["thread/archived", "thread/deleted"]);

const RUNNING_FLAGS = new Set(["waitingonapproval", "waitingonuserinput"]);

export type ActivityRuntime = "active" | "idle" | "systemError" | "unknown";

export interface ActivityOutcome {
  turnId: string;
  outcome: "completed" | "failed" | "interrupted";
  startedAtMs?: number;
  completedAtMs?: number;
}

export interface ActivityItem {
  itemId: string;
  turnId?: string;
  kind: string;
  label: string;
  startedAtMs?: number;
  completedAtMs?: number;
}

export interface ActivityEntry {
  threadId: string;
  source: string;
  title?: string;
  cwd?: string;
  runtime: ActivityRuntime;
  activeTurnIds: string[];
  runningWithoutTurnId?: boolean;
  runningStartedAtMs?: number;
  approvalRequired?: boolean;
  approvalRequestCount?: number;
  userInputRequired?: boolean;
  userInputRequestCount?: number;
  lastOutcome?: ActivityOutcome;
  latestItem?: ActivityItem;
  freshness: "current" | "stale";
  sourceGeneration: number;
}

interface ActivityState {
  threadId: string;
  title: string;
  cwd: string;
  runtimeStatus: ActivityRuntime;
  activeFlags: string[];
  freshness: "current" | "stale";
  activeTurnIds: Set<string>;
  runningWithoutTurnId: boolean;
  approvalRequestIds: Map<string, string>;
  userInputRequestIds: Map<string, string>;
  terminalTurnIds: Set<string>;
  settledTurnlessWork: boolean;
  turnOrderById: Map<string, number>;
  turnStartedAtMsById: Map<string, number>;
  fallbackStartedAtMs: number | null;
  nextTurnOrder: number;
  lastOutcomeOrder: number;
  lastOutcome: ActivityOutcome | null;
  latestItem: ActivityItem | null;
}

export type ActivityObserveResult =
  | { entry: ActivityEntry }
  | { removedThreadId: string }
  | null;

export interface ThreadActivityProjector {
  observe(message: unknown): ActivityObserveResult;
  forget(threadId: string): void;
  get(threadId: string): ActivityEntry | null;
  entries(): ActivityEntry[];
  size(): number;
}

function token(value: unknown): string {
  return asTrimmedString(value).toLowerCase().replace(/[\s_-]+/g, "");
}

function readString(value: unknown): string {
  return asTrimmedString(value);
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function secondsToMs(value: unknown): number | null {
  const seconds = finiteNumber(value);
  return seconds === null ? null : Math.round(seconds * 1000);
}

/** Drops empty values so the phone never renders a blank chip. */
function compact<T extends Record<string, unknown>>(value: T): T {
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === null || entry === undefined || entry === "") continue;
    next[key] = entry;
  }
  return next as T;
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function normalizeActivityRuntime(status: unknown): ActivityRuntime {
  const raw = isJsonObject(status) ? status.type : status;
  const value = token(raw);
  if (value === "active" || value === "running" || value === "inprogress" || value === "processing") {
    return "active";
  }
  if (value === "idle") return "idle";
  if (value === "systemerror" || value === "error" || value === "failed") return "systemError";
  return "unknown";
}

export function normalizeActivityOutcome(status: unknown, error?: unknown): string {
  const value = token(status);
  if (value === "failed" || value === "error" || error) return "failed";
  if (["interrupted", "cancelled", "canceled", "stopped"].includes(value)) return "interrupted";
  if (["completed", "complete", "success", "succeeded"].includes(value)) return "completed";
  return "";
}

function activeFlagsOf(status: unknown): string[] {
  if (normalizeActivityRuntime(status) !== "active" || !isJsonObject(status)) return [];
  return asArray(status.activeFlags)
    .map((flag) => token(flag))
    .filter((flag) => RUNNING_FLAGS.has(flag))
    .sort();
}

function truncateDisplay(value: string): string {
  return value.length > ACTIVITY_MAX_DISPLAY_CHARS
    ? `${value.slice(0, ACTIVITY_MAX_DISPLAY_CHARS - 1)}…`
    : value;
}

function semanticItem(item: JsonObject | null): { kind: string; label: string } | null {
  const value = token(item?.type);
  if (!value || value === "usermessage" || value === "hookprompt") return null;
  if (value === "reasoning" || value === "plan" || value === "todolist") {
    return { kind: "thinking", label: "Thinking" };
  }
  if (value.includes("command") || value.includes("exec")) {
    return { kind: "command", label: "Running command" };
  }
  if (value.includes("filechange") || value.includes("patch") || value.includes("apply")) {
    return { kind: "fileChange", label: "Editing files" };
  }
  if (value === "agentmessage" || value === "assistantmessage" || value === "message") {
    return { kind: "response", label: "Writing response" };
  }
  return { kind: "tool", label: "Using a tool" };
}

export function activityThreadId(message: unknown): string {
  const params = isJsonObject(message) && isJsonObject(message.params) ? message.params : {};
  const thread = isJsonObject(params.thread) ? params.thread : {};
  return (
    readString(params.threadId) ||
    readString(params.thread_id) ||
    readString(params.conversationId) ||
    readString(params.conversation_id) ||
    readString(thread.id)
  );
}

function newState(threadId: string): ActivityState {
  return {
    threadId,
    title: "",
    cwd: "",
    runtimeStatus: "unknown",
    activeFlags: [],
    freshness: "current",
    activeTurnIds: new Set(),
    runningWithoutTurnId: false,
    approvalRequestIds: new Map(),
    userInputRequestIds: new Map(),
    terminalTurnIds: new Set(),
    settledTurnlessWork: false,
    turnOrderById: new Map(),
    turnStartedAtMsById: new Map(),
    fallbackStartedAtMs: null,
    nextTurnOrder: 1,
    lastOutcomeOrder: 0,
    lastOutcome: null,
    latestItem: null,
  };
}

function hasRunningWork(state: ActivityState): boolean {
  return state.activeTurnIds.size > 0 || state.runningWithoutTurnId;
}

function hasKnownTerminalWork(state: ActivityState): boolean {
  return state.settledTurnlessWork || state.terminalTurnIds.size > 0 || state.lastOutcome !== null;
}

function rememberTerminalTurn(state: ActivityState, turnId: string): void {
  state.terminalTurnIds.add(turnId);
  while (state.terminalTurnIds.size > ACTIVITY_MAX_TERMINAL_TURNS) {
    const oldest = state.terminalTurnIds.values().next().value;
    if (oldest === undefined) break;
    state.terminalTurnIds.delete(oldest);
  }
}

function turnIdentity(params: JsonObject, turn: JsonObject): string {
  return (
    readString(turn.id) ||
    readString(params.turnId) ||
    readString(params.turn_id)
  );
}

function runtimeFor(state: ActivityState): ActivityRuntime {
  if (hasRunningWork(state)) return "active";
  return state.runtimeStatus === "active" ? "unknown" : state.runtimeStatus;
}

function projectState(state: ActivityState): ActivityEntry {
  const approvalCount = state.approvalRequestIds.size;
  const userInputCount = state.userInputRequestIds.size;
  const activeTurnIds = [...state.activeTurnIds];
  const startedAt = (turnId: string): number | undefined => {
    const value = state.turnStartedAtMsById.get(turnId);
    return value === undefined ? undefined : value;
  };
  return compact({
    threadId: state.threadId,
    source: ACTIVITY_SOURCE,
    title: truncateDisplay(state.title),
    cwd: state.cwd || undefined,
    runtime: runtimeFor(state),
    activeTurnIds,
    activeTurns: activeTurnIds.map((turnId) => compact({ turnId, startedAtMs: startedAt(turnId) })),
    runningWithoutTurnId: state.runningWithoutTurnId || undefined,
    runningStartedAtMs: state.runningWithoutTurnId ? (state.fallbackStartedAtMs ?? undefined) : undefined,
    approvalRequired: approvalCount > 0 || state.activeFlags.includes("waitingonapproval") || undefined,
    approvalRequestCount: approvalCount || undefined,
    userInputRequired: userInputCount > 0 || state.activeFlags.includes("waitingonuserinput") || undefined,
    userInputRequestCount: userInputCount || undefined,
    lastOutcome: state.lastOutcome ?? undefined,
    latestItem: state.latestItem ?? undefined,
    freshness: state.freshness,
    sourceGeneration: 1,
  }) as ActivityEntry;
}

function replaceRuntime(state: ActivityState, status: unknown): boolean {
  const next = normalizeActivityRuntime(status);
  const flags = activeFlagsOf(status);
  if (next === "active" && hasKnownTerminalWork(state) && !hasRunningWork(state)) {
    // A replayed "active" after the turn already ended is history, not news.
    return false;
  }
  const changed = state.runtimeStatus !== next || !same(state.activeFlags, flags) || state.freshness !== "current";
  state.runtimeStatus = next;
  state.activeFlags = flags;
  state.freshness = "current";
  if (next === "active" && !hasRunningWork(state)) {
    state.runningWithoutTurnId = true;
    return true;
  }
  return changed;
}

function replaceThread(state: ActivityState, thread: unknown): boolean {
  if (!isJsonObject(thread)) return false;
  let changed = false;
  const title = readString(thread.name) || readString(thread.title) || readString(thread.preview);
  if (title && state.title !== title) {
    state.title = title;
    changed = true;
  }
  const cwd = readString(thread.cwd);
  if (cwd && state.cwd !== cwd) {
    state.cwd = cwd;
    changed = true;
  }
  return replaceRuntime(state, thread.status) || changed;
}

function reduceTurnStarted(state: ActivityState, params: JsonObject): boolean {
  const turn = isJsonObject(params.turn) ? params.turn : {};
  const turnId = turnIdentity(params, turn);
  if (turnId && state.terminalTurnIds.has(turnId)) return false;
  let changed = false;
  const startedAtMs = secondsToMs(turn.startedAt ?? turn.started_at);
  if (!hasRunningWork(state)) state.latestItem = null;
  state.freshness = "current";
  if (turnId) {
    if (!state.activeTurnIds.has(turnId)) {
      state.activeTurnIds.add(turnId);
      state.turnOrderById.set(turnId, state.nextTurnOrder);
      state.nextTurnOrder += 1;
      changed = true;
    }
    const canonical = startedAtMs ?? state.fallbackStartedAtMs;
    if (canonical !== null && state.turnStartedAtMsById.get(turnId) !== canonical) {
      state.turnStartedAtMsById.set(turnId, canonical);
      changed = true;
    }
    if (state.runningWithoutTurnId) {
      state.runningWithoutTurnId = false;
      state.fallbackStartedAtMs = null;
      changed = true;
    }
  } else if (!state.runningWithoutTurnId) {
    state.runningWithoutTurnId = true;
    changed = true;
  }
  if (!turnId && startedAtMs !== null && state.fallbackStartedAtMs !== startedAtMs) {
    state.fallbackStartedAtMs = startedAtMs;
    changed = true;
  }
  if (state.runtimeStatus !== "active") {
    state.runtimeStatus = "active";
    changed = true;
  }
  return changed;
}

function settleRuntime(state: ActivityState, turnId: string): boolean {
  let changed = false;
  if (turnId && state.activeTurnIds.delete(turnId)) changed = true;
  if (state.runningWithoutTurnId && (!turnId || state.activeTurnIds.size === 0)) {
    state.runningWithoutTurnId = false;
    state.fallbackStartedAtMs = null;
    changed = true;
  }
  if (!hasRunningWork(state) && state.runtimeStatus === "active") {
    state.runtimeStatus = "idle";
    changed = true;
  }
  if (!hasRunningWork(state) && state.activeFlags.length > 0) {
    state.activeFlags = [];
    changed = true;
  }
  return changed;
}

function settleRequests(state: ActivityState, turnId: string): boolean {
  let changed = false;
  for (const requests of [state.approvalRequestIds, state.userInputRequestIds]) {
    for (const [requestId, requestTurnId] of [...requests]) {
      if ((turnId && requestTurnId === turnId) || !hasRunningWork(state)) {
        requests.delete(requestId);
        changed = true;
      }
    }
  }
  return changed;
}

function reduceTurnCompleted(state: ActivityState, params: JsonObject): boolean {
  const turn = isJsonObject(params.turn) ? params.turn : {};
  const turnId = turnIdentity(params, turn);
  if (turnId && state.terminalTurnIds.has(turnId)) return false;
  if (turnId && !state.activeTurnIds.has(turnId) && state.activeTurnIds.size > 0) {
    rememberTerminalTurn(state, turnId);
    return false;
  }
  if (!turnId && !state.runningWithoutTurnId && hasKnownTerminalWork(state)) return false;

  const startedAtMs = (turnId ? state.turnStartedAtMsById.get(turnId) : undefined) ?? state.fallbackStartedAtMs;
  let changed = settleRuntime(state, turnId);
  changed = settleRequests(state, turnId) || changed;
  state.freshness = "current";
  if (!turnId) {
    state.settledTurnlessWork = true;
    return changed;
  }
  const order = state.turnOrderById.get(turnId) ?? state.nextTurnOrder;
  state.turnOrderById.set(turnId, order);
  state.nextTurnOrder = Math.max(state.nextTurnOrder, order + 1);
  rememberTerminalTurn(state, turnId);
  if (order < state.lastOutcomeOrder) return changed;
  const outcome = compact({
    turnId,
    outcome: normalizeActivityOutcome(turn.status ?? params.status, turn.error ?? params.error) || "completed",
    startedAtMs: secondsToMs(turn.startedAt ?? turn.started_at) ?? startedAtMs ?? undefined,
    completedAtMs: secondsToMs(turn.completedAt ?? turn.completed_at) ?? undefined,
  }) as ActivityOutcome;
  if (!same(state.lastOutcome, outcome)) {
    state.lastOutcome = outcome;
    state.lastOutcomeOrder = order;
    changed = true;
  }
  return changed;
}

function reduceItemLifecycle(state: ActivityState, params: JsonObject, method: string): boolean {
  const item = isJsonObject(params.item) ? params.item : {};
  const turnId = readString(params.turnId) || readString(params.turn_id);
  if (turnId && state.terminalTurnIds.has(turnId)) return false;
  if (!turnId && hasKnownTerminalWork(state) && !hasRunningWork(state)) return false;
  const itemId = readString(item.id) || readString(item.itemId) || readString(item.item_id);
  const descriptor = semanticItem(item);
  if (!itemId || !descriptor) return false;
  const at = method === "item/started"
    ? finiteNumber(params.startedAtMs ?? params.started_at_ms)
    : finiteNumber(params.completedAtMs ?? params.completed_at_ms);
  let next = compact({
    itemId,
    turnId: turnId || undefined,
    kind: descriptor.kind,
    label: descriptor.label,
    ...(at !== null ? (method === "item/started" ? { startedAtMs: at } : { completedAtMs: at }) : {}),
  }) as ActivityItem;
  if (method === "item/completed" && state.latestItem) {
    if (state.latestItem.itemId !== itemId || (state.latestItem.turnId ?? "") !== turnId) return false;
    next = { ...state.latestItem, ...next };
  }
  if (same(state.latestItem, next)) return false;
  state.latestItem = next;
  return true;
}

function rememberRequest(state: ActivityState, requests: Map<string, string>, message: JsonObject): boolean {
  const id = message.id;
  if (id === undefined || id === null) return false;
  const key = String(id);
  if (requests.has(key)) return false;
  const params = isJsonObject(message.params) ? message.params : {};
  const turn = isJsonObject(params.turn) ? params.turn : {};
  const turnId = turnIdentity(params, turn);
  if (
    (turnId && state.terminalTurnIds.has(turnId)) ||
    (!turnId && hasKnownTerminalWork(state) && !hasRunningWork(state))
  ) {
    return false;
  }
  requests.set(key, turnId);
  return true;
}

function resolveRequest(state: ActivityState, params: JsonObject): boolean {
  const id = params.requestId ?? params.request_id;
  if (id === undefined || id === null) return false;
  const key = String(id);
  const approval = state.approvalRequestIds.delete(key);
  const userInput = state.userInputRequestIds.delete(key);
  return approval || userInput;
}

function reduce(state: ActivityState, message: JsonObject): boolean {
  const method = readString(message.method);
  const params = isJsonObject(message.params) ? message.params : {};
  if (APPROVAL_METHODS.has(method)) return rememberRequest(state, state.approvalRequestIds, message);
  if (USER_INPUT_METHODS.has(method)) return rememberRequest(state, state.userInputRequestIds, message);
  switch (method) {
    case "thread/started":
      return replaceThread(state, params.thread);
    case "thread/name/updated": {
      const title = readString(params.threadName) || readString(params.thread_name) || readString(params.name) || readString(params.title);
      if (!title || state.title === title) return false;
      state.title = title;
      return true;
    }
    case "thread/status/changed":
      return replaceRuntime(state, params.status);
    case "thread/closed":
      if (state.freshness === "stale") return false;
      state.freshness = "stale";
      return true;
    case "turn/started":
      return reduceTurnStarted(state, params);
    case "turn/completed":
      return reduceTurnCompleted(state, params);
    case "item/started":
    case "item/completed":
      return reduceItemLifecycle(state, params, method);
    case "serverRequest/resolved":
      return resolveRequest(state, params);
    default:
      return false;
  }
}

export function createThreadActivityProjector(options: {
  maxThreads?: number;
  maxInactive?: number;
} = {}): ThreadActivityProjector {
  const maxThreads = options.maxThreads ?? ACTIVITY_MAX_THREADS;
  const maxInactive = options.maxInactive ?? ACTIVITY_MAX_INACTIVE;
  const states = new Map<string, ActivityState>();

  function isInactive(entry: ActivityEntry): boolean {
    return (
      entry.runtime !== "active" &&
      entry.runningWithoutTurnId !== true &&
      entry.approvalRequired !== true &&
      entry.userInputRequired !== true
    );
  }

  function evict(): string[] {
    const removed: string[] = [];
    let inactive = [...states.values()].filter((state) => isInactive(projectState(state))).length;
    for (const [threadId, state] of states) {
      if (inactive <= maxInactive) break;
      if (!isInactive(projectState(state))) continue;
      states.delete(threadId);
      removed.push(threadId);
      inactive -= 1;
    }
    return removed;
  }

  return {
    observe(message: unknown): ActivityObserveResult {
      if (!isJsonObject(message)) return null;
      const method = readString(message.method);
      const threadId = activityThreadId(message);
      if (!method || !threadId) return null;
      if (REMOVAL_METHODS.has(method)) {
        states.delete(threadId);
        return { removedThreadId: threadId };
      }
      const state = states.get(threadId) ?? newState(threadId);
      if (!reduce(state, message)) return null;
      states.set(threadId, state);
      while (states.size > maxThreads) {
        const oldest = states.keys().next().value;
        if (oldest === undefined || oldest === threadId) break;
        states.delete(oldest);
      }
      evict();
      return { entry: projectState(state) };
    },
    forget(threadId: string): void {
      states.delete(threadId);
    },
    get(threadId: string): ActivityEntry | null {
      const state = states.get(threadId);
      return state ? projectState(state) : null;
    },
    entries(): ActivityEntry[] {
      return [...states.values()]
        .map(projectState)
        .sort((left, right) => left.threadId.localeCompare(right.threadId));
    },
    size(): number {
      return states.size;
    },
  };
}

/** Threads the phone asked to follow; the session filters pushes with it. */
export type ActivitySubscriptions = { has(threadId: string): boolean };

export interface ActivityFollowChange {
  kind: "follow" | "unfollow";
  threadId: string;
}

/**
 * The phone's follow list, owned outside the projector: the handler that answers
 * `remodex/activity/subscribe` writes to it, the session listens so delivery
 * starts on the first follow and stops again when the last one goes away.
 */
export interface ActivityFollowList extends ActivitySubscriptions {
  add(threadId: string): void;
  remove(threadId: string): void;
  ids(): string[];
  onChange(listener: (change: ActivityFollowChange) => void): void;
}

export function createActivityFollowList(): ActivityFollowList {
  const ids = new Set<string>();
  const listeners = new Set<(change: ActivityFollowChange) => void>();
  const notify = (change: ActivityFollowChange): void => {
    for (const listener of [...listeners]) {
      try {
        listener(change);
      } catch {
        // A broken listener must not break the subscribe reply.
      }
    }
  };
  return {
    has: (threadId) => ids.has(threadId),
    add(threadId: string): void {
      if (!threadId || ids.has(threadId)) return;
      ids.add(threadId);
      notify({ kind: "follow", threadId });
    },
    remove(threadId: string): void {
      if (!ids.delete(threadId)) return;
      notify({ kind: "unfollow", threadId });
    },
    ids: () => [...ids],
    onChange(listener): void {
      listeners.add(listener);
    },
  };
}

export interface ActivityDelta {
  upserts: ActivityEntry[];
  removedThreadIds: string[];
  ordered: ActivityEntry[];
}

/**
 * Coalesces projector changes into the `remodex/activity/updated` payload, and
 * decides whether a change must be flushed at once (attention changes) or may
 * wait for the coalescing window.
 */
export function createActivityDelivery(options: {
  coalesceMs?: number;
  maxInactive?: number;
  schedule?: (callback: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
  send: (frame: {
    baseRevision: number;
    revision: number;
    upserts: ActivityEntry[];
    removedThreadIds: string[];
  }) => void;
  now?: () => number;
}): {
  subscribe(): ActivityDelta;
  unsubscribe(): void;
  ingest(result: ActivityObserveResult): void;
  flush(): void;
  setFollows(threadIds: string[]): void;
  isSubscribed(): boolean;
  pending(): boolean;
  revision(): number;
  dispose(): void;
} {
  const coalesceMs = options.coalesceMs ?? ACTIVITY_COALESCE_MS;
  const maxInactive = options.maxInactive ?? ACTIVITY_MAX_INACTIVE;
  const schedule = options.schedule ?? ((callback, ms) => setTimeout(callback, ms));
  const cancel = options.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const entries = new Map<string, ActivityEntry>();
  const pendingUpserts = new Map<string, ActivityEntry>();
  const pendingRemoved = new Set<string>();
  let subscribed = false;
  let revision = 0;
  let delivered = 0;
  let timer: unknown = null;
  let disposed = false;
  /** Ids the phone follows; kept in sync from the handler via `setFollows`. */
  let follows: string[] = [];

  function clearTimer(): void {
    if (timer === null) return;
    cancel(timer);
    timer = null;
  }

  function clearPending(): void {
    clearTimer();
    pendingUpserts.clear();
    pendingRemoved.clear();
  }

  function snapshot(): ActivityDelta {
    return {
      upserts: [],
      removedThreadIds: [],
      ordered: [...entries.values()].sort((left, right) => left.threadId.localeCompare(right.threadId)),
    };
  }

  function hasPending(): boolean {
    return pendingUpserts.size > 0 || pendingRemoved.size > 0;
  }

  function isUrgent(previous: ActivityEntry | null, next: ActivityEntry): boolean {
    if (!previous || previous.source !== next.source) return true;
    return (
      previous.runtime !== next.runtime ||
      previous.runningWithoutTurnId !== next.runningWithoutTurnId ||
      previous.approvalRequestCount !== next.approvalRequestCount ||
      previous.approvalRequired !== next.approvalRequired ||
      previous.userInputRequestCount !== next.userInputRequestCount ||
      previous.userInputRequired !== next.userInputRequired ||
      previous.freshness !== next.freshness ||
      !same(previous.activeTurnIds, next.activeTurnIds) ||
      !same(previous.lastOutcome, next.lastOutcome)
    );
  }

  function flush(): void {
    clearTimer();
    // No followed thread means nobody is listening, even mid-batch.
    if (!subscribed || follows.length === 0 || !hasPending()) return;
    const delta: ActivityDelta = {
      upserts: [...pendingUpserts.values()]
        .filter((entry) => follows.includes(entry.threadId))
        .sort((left, right) => left.threadId.localeCompare(right.threadId)),
      removedThreadIds: [...pendingRemoved].filter((threadId) => follows.includes(threadId)).sort(),
      ordered: [...entries.values()].sort((left, right) => left.threadId.localeCompare(right.threadId)),
    };
    if (delta.upserts.length === 0 && delta.removedThreadIds.length === 0) {
      // Nothing followed changed: the batch is dropped without a revision bump.
      pendingUpserts.clear();
      pendingRemoved.clear();
      return;
    }
    const baseRevision = delivered;
    delivered = revision;
    pendingUpserts.clear();
    pendingRemoved.clear();
    options.send({
      baseRevision,
      revision,
      upserts: delta.upserts,
      removedThreadIds: delta.removedThreadIds,
    });
  }

  function upsert(entry: ActivityEntry, urgent: boolean): void {
    if (disposed || !entry || !entry.threadId) return;
    const serialized = JSON.stringify(entry);
    const previous = entries.get(entry.threadId) ?? null;
    if (previous && JSON.stringify(previous) === serialized) return;
    entries.delete(entry.threadId);
    entries.set(entry.threadId, entry);
    const removed = evictInactive();
    commit({ upserts: [entry], removedThreadIds: removed, urgent: urgent || removed.length > 0 });
  }

  function remove(threadId: string): void {
    if (disposed || !entries.delete(threadId)) return;
    commit({ upserts: [], removedThreadIds: [threadId], urgent: true });
  }

  function evictInactive(): string[] {
    const removed: string[] = [];
    let inactive = [...entries.values()].filter(isInactiveEntry).length;
    for (const [threadId, entry] of entries) {
      if (inactive <= maxInactive) break;
      if (!isInactiveEntry(entry)) continue;
      entries.delete(threadId);
      removed.push(threadId);
      inactive -= 1;
    }
    return removed;
  }

  function isInactiveEntry(entry: ActivityEntry): boolean {
    return (
      entry.runtime !== "active" &&
      entry.runningWithoutTurnId !== true &&
      entry.approvalRequired !== true &&
      entry.userInputRequired !== true
    );
  }

  function setFollows(threadIds: string[]): void {
    follows = [...new Set(threadIds.filter((threadId) => threadId.length > 0))];
    if (follows.length === 0) {
      // Nobody follows anything any more: stop delivering, forget the batch.
      clearPending();
      subscribed = false;
      delivered = revision;
      return;
    }
    if (!subscribed) {
      // The first follow is the phone opting in; it needs everything known.
      subscribed = true;
      delivered = revision;
    }
    // A new follower needs whatever the projector already knows about its threads.
    for (const threadId of follows) {
      const entry = entries.get(threadId);
      if (entry) pendingUpserts.set(threadId, entry);
    }
    if (pendingUpserts.size > 0) timer ??= schedule(flush, coalesceMs);
  }

  function commit(change: { upserts: ActivityEntry[]; removedThreadIds: string[]; urgent: boolean }): void {
    revision += 1;
    if (!subscribed) return;
    for (const entry of change.upserts) {
      pendingRemoved.delete(entry.threadId);
      pendingUpserts.set(entry.threadId, entry);
    }
    for (const threadId of change.removedThreadIds) {
      pendingUpserts.delete(threadId);
      pendingRemoved.add(threadId);
    }
    if (change.urgent) flush();
    else if (timer === null) timer = schedule(flush, coalesceMs);
  }

  return {
    subscribe(): ActivityDelta {
      clearPending();
      subscribed = true;
      delivered = revision;
      return snapshot();
    },
    unsubscribe(): void {
      subscribed = false;
      clearPending();
      delivered = revision;
    },
    ingest(result: ActivityObserveResult): void {
      if (!result) return;
      if ("removedThreadId" in result) {
        remove(result.removedThreadId);
        return;
      }
      const previous = entries.get(result.entry.threadId) ?? null;
      upsert(result.entry, isUrgent(previous, result.entry));
    },
    flush,
    setFollows,
    isSubscribed: () => subscribed,
    pending: hasPending,
    revision: () => revision,
    dispose(): void {
      disposed = true;
      subscribed = false;
      clearPending();
      entries.clear();
    },
  };
}

/** The payload the phone receives: everything it needs to resync from scratch. */
/** Answer to `remodex/activity/subscribe`: everything the phone missed. */
export function activitySnapshotParams(
  entries: ActivityEntry[],
  epoch: string,
  revision: number,
): JsonObject {
  return {
    schemaVersion: ACTIVITY_SCHEMA_VERSION,
    epoch,
    revision,
    coverage: "observedThreads",
    entries: entries as unknown as JsonValue,
  };
}

export function activityUpdatedParams(
  frame: { baseRevision: number; revision: number; upserts: ActivityEntry[]; removedThreadIds: string[] },
  epoch: string,
): JsonObject {
  return {
    schemaVersion: ACTIVITY_SCHEMA_VERSION,
    epoch,
    baseRevision: frame.baseRevision,
    revision: frame.revision,
    upserts: frame.upserts as unknown as JsonValue,
    removedThreadIds: frame.removedThreadIds as unknown as JsonValue,
  };
}
