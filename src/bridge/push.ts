// APNs completion pushes, shared by the bridge and the relay protocol.
//
// Ported from `phodex-bridge/src/{push-notification-service-client,push-notification-completion-dedupe,push-notification-tracker,notifications-handler}.js`.
// The bridge never talks to Apple directly: it asks the relay's push service to
// deliver, authenticating with the session's notification secret. Everything here
// is transport-injected so the tracking rules can be tested without a network.

import type { JsonValue, JsonObject } from "../core/json";
import { asArray, asObject, isJsonObject } from "../core/json";
import { toHex, utf8 } from "../core/encoding";
import { getSecureBackend } from "../secure/backend";

export const PUSH_REGISTER_PATH = "/v1/push/session/register-device";
export const PUSH_NOTIFY_COMPLETION_PATH = "/v1/push/session/notify-completion";
export const PUSH_PREVIEW_MAX_CHARS = 160;
export const PUSH_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_COMPLETION_AGE_MS = 5 * 60 * 1000;

/** Same shape as the relay clients: `{status, body}` keeps error mapping uniform. */
export interface PushHttpPost {
  (url: string, payload: unknown): Promise<{ status: number; body: JsonValue }>;
}

export interface PushServiceClient {
  readonly hasConfiguredBaseUrl: boolean;
  registerDevice(params: {
    deviceToken: string;
    alertsEnabled: boolean;
    apnsEnvironment: "production" | "development";
  }): Promise<JsonValue>;
  notifyCompletion(params: {
    threadId: string;
    turnId?: string | null;
    result: "completed" | "failed";
    title: string;
    body: string;
    dedupeKey: string;
  }): Promise<JsonValue>;
}

export function normalizePreviewText(value: unknown, maxChars = PUSH_PREVIEW_MAX_CHARS): string {
  if (typeof value !== "string") return "";
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 1).trimEnd()}…` : collapsed;
}

export function fallbackBodyForResult(result: "completed" | "failed"): string {
  return result === "failed" ? "Run failed" : "Response ready";
}

/** Relay-side collapse id: stable per run so a retry replaces the previous banner. */
export function pushDedupeCollapseId(dedupeKey: string): string {
  return toHex(getSecureBackend().sha256(utf8(dedupeKey)));
}

export function createPushServiceClient(options: {
  relayUrl: string;
  sessionId: string;
  notificationSecret: string;
  post: PushHttpPost;
  retryLimit?: number;
  retryBaseDelayMs?: number;
  schedule?: (callback: () => void, delayMs: number) => unknown;
}): PushServiceClient {
  const base = options.relayUrl.replace(/\/+$/, "");
  const retryLimit = Math.max(0, options.retryLimit ?? 2);
  const retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? 500);
  const schedule =
    options.schedule ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));

  async function postJson(path: string, payload: JsonObject): Promise<JsonValue> {
    if (!base) throw new Error("Push notifications require a relay URL.");
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= retryLimit + 1; attempt += 1) {
      const response = await options.post(`${base}${path}`, payload);
      if (response.status >= 200 && response.status < 300) {
        return response.body ?? { ok: true };
      }
      const body = isJsonObject(response.body) ? response.body : {};
      const message =
        (typeof body.error === "string" && body.error) ||
        (typeof body.message === "string" && body.message) ||
        `HTTP ${response.status}`;
      lastError = new Error(message);
      if (response.status < 500 || attempt > retryLimit) throw lastError;
      await new Promise<void>((resolve) => schedule(resolve, retryBaseDelayMs * 2 ** (attempt - 1)));
    }
    throw lastError ?? new Error("Push request failed.");
  }

  return {
    hasConfiguredBaseUrl: base.length > 0,
    registerDevice: (params) =>
      postJson(PUSH_REGISTER_PATH, {
        sessionId: options.sessionId,
        notificationSecret: options.notificationSecret,
        deviceToken: params.deviceToken,
        alertsEnabled: params.alertsEnabled,
        apnsEnvironment: params.apnsEnvironment,
      }),
    notifyCompletion: (params) =>
      postJson(PUSH_NOTIFY_COMPLETION_PATH, {
        sessionId: options.sessionId,
        notificationSecret: options.notificationSecret,
        threadId: params.threadId,
        turnId: params.turnId ?? null,
        result: params.result,
        title: params.title,
        body: params.body,
        dedupeKey: params.dedupeKey,
      }),
  };
}

export interface PushCompletionDedupe {
  hasSuccessfulNotification(receiptKey: string): boolean;
  beginNotification(receiptKey: string): boolean;
  commitNotification(receiptKey: string): void;
}

/**
 * Local receipt guard: a run notifies at most once even when the relay accepts a
 * retry, and receipts expire so long-lived bridges do not grow without bound.
 */
export function createPushCompletionDedupe(options: {
  now: () => number;
  storage?: { read(): JsonValue; write(value: JsonValue): void };
  ttlMs?: number;
}): PushCompletionDedupe {
  const ttlMs = options.ttlMs ?? PUSH_DEDUPE_TTL_MS;
  const delivered = new Map<string, number>();
  const inFlight = new Set<string>();

  const persisted = options.storage?.read();
  if (isJsonObject(persisted)) {
    for (const [key, value] of Object.entries(persisted)) {
      if (typeof value === "number" && Number.isFinite(value)) delivered.set(key, value);
    }
  }
  prune();

  function prune(): void {
    const cutoff = options.now() - ttlMs;
    for (const [key, stamp] of delivered) {
      if (stamp < cutoff) delivered.delete(key);
    }
  }

  function persist(): void {
    const next: JsonObject = {};
    for (const [key, stamp] of delivered) next[key] = stamp;
    options.storage?.write(next);
  }

  return {
    hasSuccessfulNotification(receiptKey: string): boolean {
      prune();
      return delivered.has(receiptKey);
    },
    beginNotification(receiptKey: string): boolean {
      if (inFlight.has(receiptKey)) return false;
      inFlight.add(receiptKey);
      return true;
    },
    commitNotification(receiptKey: string): void {
      inFlight.delete(receiptKey);
      delivered.set(receiptKey, options.now());
      persist();
    },
  };
}

export interface PushNotificationTracker {
  /** Feed every outbound JSON-RPC frame; returns true when the frame was consumed. */
  handleOutbound(raw: string): boolean;
  threadTitle(threadId: string): string | null;
  liveRunCount(): number;
}

interface LiveRun {
  threadId: string;
  turnId: string | null;
  startedAt: number;
}

/**
 * Watches Codex traffic and pushes one notification per finished turn.
 *
 * Notifications are intentionally narrow: a title (thread name) and a body
 * ("Response ready", or the failure message). Run content never leaves the Mac
 * through this path — the phone fetches the thread over the encrypted channel.
 */
export function createPushNotificationTracker(options: {
  sessionId: string;
  pushServiceClient: PushServiceClient;
  now: () => number;
  previewMaxChars?: number;
}): PushNotificationTracker {
  const previewMaxChars = options.previewMaxChars ?? PUSH_PREVIEW_MAX_CHARS;
  const threadTitles = new Map<string, string>();
  const runs = new Map<string, LiveRun>();
  const dedupe = createPushCompletionDedupe({ now: options.now });

  function rememberThreads(value: JsonValue | undefined): void {
    const source = asObject(value);
    if (!source) return;
    const list = asArray(source.threads) ?? asArray(source.data);
    if (!list) return;
    for (const entry of list) {
      const thread = asObject(entry);
      if (!thread) continue;
      const id = typeof thread.id === "string" ? thread.id.trim() : "";
      if (!id) continue;
      const title =
        (typeof thread.title === "string" && thread.title.trim()) ||
        (typeof thread.name === "string" && thread.name.trim()) ||
        "";
      if (title) threadTitles.set(id, title);
    }
  }

  /** Title spellings the app-server used over time (`extractThreadTitle`). */
  const TITLE_KEYS = ["threadName", "thread_name", "name", "title"] as const;

  function titleFrom(value: JsonValue | undefined): string {
    const record = asObject(value);
    if (!record) return "";
    for (const key of TITLE_KEYS) {
      const candidate = record[key];
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    }
    return "";
  }

  /**
   * Remembers a title from any message that names one: a rename, a started
   * thread, or a `thread/read` row. Without this a push falls back to
   * "New Thread" even though the task has a name.
   */
  function rememberThreadTitle(threadIdValue: unknown, ...sources: Array<JsonValue | undefined>): void {
    const threadId = typeof threadIdValue === "string" ? threadIdValue.trim() : "";
    if (!threadId) return;
    for (const source of sources) {
      const record = asObject(source);
      if (!record) continue;
      const title = titleFrom(record) || titleFrom(record.thread);
      if (title) {
        threadTitles.set(threadId, title);
        return;
      }
    }
  }

  function runKey(threadId: string, turnId: string | null): string {
    return turnId ? `${threadId}\u0000${turnId}` : threadId;
  }

  function receiptKey(run: LiveRun): string {
    return JSON.stringify([run.threadId, run.turnId ? `turn:${run.turnId}` : "generated"]);
  }

  function readStatus(params: JsonObject): string {
    const status = asObject(params.status);
    const turn = asObject(params.turn);
    const turnStatus = turn && typeof turn.status === "string" ? turn.status : null;
    const candidates = [
      turnStatus,
      status && typeof status.type === "string" ? status.type : null,
      status && typeof status.status === "string" ? status.status : null,
      typeof params.status === "string" ? params.status : null,
    ];
    for (const candidate of candidates) {
      if (candidate && candidate.trim()) return candidate.trim().toLowerCase();
    }
    return "";
  }

  function failureMessage(params: JsonObject): string {
    const turn = asObject(params.turn);
    const error = asObject(params.error);
    const turnError = turn ? asObject(turn.error) : null;
    const candidates = [
      typeof params.message === "string" ? params.message : null,
      error && typeof error.message === "string" ? error.message : null,
      turnError && typeof turnError.message === "string" ? turnError.message : null,
    ];
    for (const candidate of candidates) {
      const normalized = normalizePreviewText(candidate);
      if (normalized) return normalized;
    }
    return "";
  }

  function isTerminalStatus(status: string): boolean {
    return [
      "completed",
      "complete",
      "done",
      "finished",
      "succeeded",
      "success",
      "failed",
      "failure",
      "error",
      "stopped",
      "interrupted",
      "cancelled",
      "canceled",
      "aborted",
    ].includes(status);
  }

  function classify(params: JsonObject): "completed" | "failed" | null {
    const status = readStatus(params);
    if (!status) return failureMessage(params) ? "failed" : "completed";
    if (status.includes("fail") || status.includes("error")) return "failed";
    if (["completed", "complete", "done", "finished", "succeeded", "success"].includes(status)) {
      return "completed";
    }
    return null;
  }

  async function notify(run: LiveRun, result: "completed" | "failed"): Promise<void> {
    if (!options.pushServiceClient.hasConfiguredBaseUrl) return;
    const key = receiptKey(run);
    if (dedupe.hasSuccessfulNotification(key)) return;
    if (!dedupe.beginNotification(key)) return;
    const title = normalizePreviewText(threadTitles.get(run.threadId)) || "New Thread";
    const body = normalizePreviewText(fallbackBodyForResult(result), previewMaxChars);
    try {
      const delivery = await options.pushServiceClient.notifyCompletion({
        threadId: run.threadId,
        turnId: run.turnId,
        result,
        title,
        body,
        dedupeKey: JSON.stringify([options.sessionId, key]),
      });
      const accepted = isJsonObject(delivery) && delivery.ok === true;
      if (accepted) dedupe.commitNotification(key);
    } catch {
      // A failed push must never disturb the Codex session; the next turn can retry.
    } finally {
      runs.delete(runKey(run.threadId, run.turnId));
    }
  }

  return {
    handleOutbound(raw: string): boolean {
      let parsed: JsonValue;
      try {
        parsed = JSON.parse(raw) as JsonValue;
      } catch {
        return false;
      }
      if (!isJsonObject(parsed)) return false;
      const method = typeof parsed.method === "string" ? parsed.method.trim() : "";
      if (!method) return false;
      const params = asObject(parsed.params) ?? {};

      switch (method) {
        case "thread/list":
          rememberThreads(parsed.result);
          return false;
        case "thread/name/updated":
        case "thread/started":
        case "thread/resumed":
        case "thread/name/set": {
          const thread = asObject(params.thread);
          const threadId =
            (typeof params.threadId === "string" && params.threadId) ||
            (typeof params.thread_id === "string" && params.thread_id) ||
            (thread && typeof thread.id === "string" ? thread.id : "");
          rememberThreadTitle(threadId, asObject(parsed.result), params, params.thread);
          return false;
        }
        case "turn/started": {
          const threadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
          if (!threadId || isTerminalStatus(readStatus(params))) return false;
          const turn = asObject(params.turn);
          const turnId =
            (turn && typeof turn.id === "string" && turn.id.trim()) ||
            (typeof params.turnId === "string" && params.turnId.trim()) ||
            null;
          runs.set(runKey(threadId, turnId), { threadId, turnId, startedAt: options.now() });
          return false;
        }
        case "turn/completed":
        case "turn/failed": {
          const threadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
          if (!threadId) return false;
          const turn = asObject(params.turn);
          const turnId =
            (turn && typeof turn.id === "string" && turn.id.trim()) ||
            (typeof params.turnId === "string" && params.turnId.trim()) ||
            null;
          const result = method === "turn/failed" ? "failed" : classify(params) ?? "completed";
          const run = runs.get(runKey(threadId, turnId)) ?? { threadId, turnId, startedAt: options.now() };
          void notify(run, result);
          return false;
        }
        default:
          return false;
      }
    },
    threadTitle(threadId: string): string | null {
      return threadTitles.get(threadId) ?? null;
    },
    liveRunCount(): number {
      return runs.size;
    },
  };
}

export function readAPNsEnvironment(value: unknown): "production" | "development" {
  return value === "development" ? "development" : "production";
}

/** `notifications/push/register` — the phone hands over its APNs token. */
export function createNotificationsHandler(options: {
  pushServiceClient: PushServiceClient;
}): (request: { id?: unknown; params?: unknown }) => Promise<JsonObject> {
  return async (request): Promise<JsonObject> => {
    const params = asObject(request.params as JsonValue) ?? {};
    if (!options.pushServiceClient.hasConfiguredBaseUrl) {
      const skipped: JsonObject = { ok: false, skipped: true, completionPushEnabled: false };
      return skipped;
    }
    const deviceToken = typeof params.deviceToken === "string" ? params.deviceToken.trim() : "";
    if (!deviceToken) {
      throw Object.assign(new Error("notifications/push/register requires a deviceToken."), {
        errorCode: "missing_device_token",
      });
    }
    const alertsEnabled = params.alertsEnabled === true;
    const apnsEnvironment = readAPNsEnvironment(params.appEnvironment);
    const registration = await options.pushServiceClient.registerDevice({
      deviceToken,
      alertsEnabled,
      apnsEnvironment,
    });
    const registrationObject = asObject(registration) ?? {};
    const ok = registrationObject.ok === true;
    const skipped = registrationObject.skipped === true;
    return {
      ok,
      skipped,
      alertsEnabled,
      apnsEnvironment,
      completionPushEnabled: ok && !skipped && alertsEnabled && registrationObject.pushEnabled === true,
    };
  };
}
