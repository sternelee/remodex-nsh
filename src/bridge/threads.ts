// Bridge-owned thread and account actions that the original bridge answered itself
// (`thread/archive`, `thread/fork`, `thread/generateTitle`, `thread/name/set`,
// `thread/turns/list`, `account/login/start|cancel|logout`), so the phone does not
// need app-server internals. The original answered renames from its git handler
// (`phodex-bridge/src/git-handler.js:96`); the parameter spellings it accepted are kept.

import type { JsonObject, JsonValue } from "../core/json";
import { asArray, asObject, asTrimmedString, isJsonObject } from "../core/json";
import type { BridgeHandler, BridgeHandlerContext, BridgeRpcRequest } from "./router";
import type { PendingAuthLoginStore } from "./pending-login";
import { createActivityFollowList } from "./activity";
import type { ActivityFollowList } from "./activity";
import { buildErrorResponse } from "./router";

export const THREAD_LOCAL_METHODS = [
  "thread/archive",
  "thread/unarchive",
  "thread/fork",
  "thread/generateTitle",
  "thread/name/set",
  "thread/turns/list",
  "thread/search",
  "thread/goal/get",
  "thread/goal/read",
  "thread/goal/set",
  "thread/goal/clear",
] as const;

// `account/login/start` is not here on purpose: Codex answers it with the login
// id *and* the sign-in URL, and the phone needs both to open its own browser
// (`CodexService+Account.swift:268`). The bridge only watches that reply.
export const ACCOUNT_LOCAL_METHODS = [
  "account/login/cancel",
  "account/login/complete",
  "account/logout",
  "account/login/openOnMac",
] as const;

export const ACTIVITY_LOCAL_METHODS = [
  "remodex/activity/read",
  "remodex/activity/subscribe",
  "remodex/activity/unsubscribe",
  "turn/activity",
] as const;

/** Method names the app-server and the shipping iPhone app actually use, plus accepted aliases. */
export const METHOD_ALIASES: Record<string, string> = {
  "thread/goal/read": "thread/goal/get",
  "opencode/models": "remodex/opencode/models",
  "desktop/preferences/write": "desktop/preferences/update",
  "desktop/continueOnMac": "desktop/continueOnDesktop",
  "desktop/handoff": "desktop/continueOnDesktop",
};

export const DESKTOP_LOCAL_METHODS = [
  "desktop/preferences/read",
  "desktop/preferences/write",
  "desktop/preferences/update",
  "desktop/wakeDisplay",
  "desktop/continueOnDesktop",
  "desktop/continueOnMac",
  "desktop/handoff",
  "desktop/bridge/updateAndRestart",
  "desktop/handoff/status",
] as const;

export type ThreadRequest = (method: string, params: JsonObject, options?: { timeoutMs?: number }) => Promise<JsonValue>;

export interface ThreadOperationsOptions {
  request: ThreadRequest;
  now?: () => number;
  /** Local preferences file (desktop/preferences/*). */
  preferences?: { read(): Promise<JsonObject>; write(value: JsonObject): Promise<void> };
  wakeDisplay?: () => Promise<void>;
}

export interface ThreadOperations {
  archive(threadId: string, archived: boolean): Promise<JsonValue>;
  fork(threadId: string, options?: { title?: string }): Promise<JsonValue>;
  generateTitle(threadId: string): Promise<JsonValue>;
  rename(threadId: string, name: string): Promise<JsonValue>;
  listTurns(threadId: string, options?: { limit?: number; cursor?: string }): Promise<JsonValue>;
  search(query: string, threads: JsonValue[]): JsonValue;
  goal(threadId: string, action: "read" | "set" | "clear", value?: JsonValue): Promise<JsonValue>;
}

/** The original accepted four spellings of a thread id (`git-handler.js:161`). */
function requireThreadId(params: JsonObject): string {
  const threadId =
    asTrimmedString(params.threadId) ||
    asTrimmedString(params.thread_id) ||
    asTrimmedString(params.conversationId) ||
    asTrimmedString(params.conversation_id);
  if (!threadId) {
    throw Object.assign(new Error("This request needs a threadId."), { errorCode: "missing_thread_id" });
  }
  return threadId;
}

/** Thread name spellings the original bridge accepted for `thread/name/set`. */
function requireThreadName(params: JsonObject): string {
  const name =
    asTrimmedString(params.name) ||
    asTrimmedString(params.threadName) ||
    asTrimmedString(params.thread_name) ||
    asTrimmedString(params.title);
  if (!name) {
    throw Object.assign(new Error("A thread name is required."), { errorCode: "missing_thread_name" });
  }
  return name;
}

export function createThreadOperations(options: ThreadOperationsOptions): ThreadOperations {
  return {
    async archive(threadId: string, archived: boolean): Promise<JsonValue> {
      const method = archived ? "thread/archive" : "thread/unarchive";
      const result = await options.request(method, { threadId });
      return { threadId, archived, result };
    },
    async fork(threadId: string, forkOptions?: { title?: string }): Promise<JsonValue> {
      const params: JsonObject = { threadId };
      if (forkOptions?.title) params.title = forkOptions.title;
      const result = await options.request("thread/fork", params);
      const record = isJsonObject(result) ? result : {};
      const forkedRow = asObject(record.thread) ?? record;
      const newThreadId =
        asTrimmedString(record.threadId) || asTrimmedString(forkedRow.id) || null;
      // The phone names the new task in its list before the next refresh arrives.
      const title = asTrimmedString(forkedRow.title) || asTrimmedString(forkedRow.name) || null;
      return { threadId, forkedThreadId: newThreadId, title, result };
    },
    async rename(threadId: string, name: string): Promise<JsonValue> {
      const result = await options.request("thread/name/set", { threadId, name });
      // The original echoed both spellings so either client keyed the row.
      return { threadId, thread_id: threadId, name, title: name, result };
    },
    async generateTitle(threadId: string): Promise<JsonValue> {
      const result = await options.request("thread/generateTitle", { threadId });
      const record = isJsonObject(result) ? result : {};
      return {
        threadId,
        title: asTrimmedString(record.title) || asTrimmedString(record.name) || "",
        result,
      };
    },
    async listTurns(threadId: string, listOptions?: { limit?: number; cursor?: string }): Promise<JsonValue> {
      const params: JsonObject = { threadId };
      if (typeof listOptions?.limit === "number") params.limit = listOptions.limit;
      if (listOptions?.cursor) params.cursor = listOptions.cursor;
      const result = await options.request("thread/turns/list", params);
      const record = isJsonObject(result) ? result : {};
      const turns = asArray(record.turns) ?? asArray(record.data) ?? [];
      return {
        threadId,
        turns,
        cursor: asTrimmedString(record.nextCursor) || asTrimmedString(record.cursor) || null,
      };
    },
    search(query: string, threads: JsonValue[]): JsonValue {
      const needle = query.trim().toLowerCase();
      if (!needle) return threads;
      return threads.filter((thread) => {
        if (!isJsonObject(thread)) return false;
        const haystack = [
          asTrimmedString(thread.title),
          asTrimmedString(thread.name),
          asTrimmedString(thread.preview),
          asTrimmedString(thread.cwd),
        ]
          .join(" ")
          .toLowerCase();
        return haystack.includes(needle);
      });
    },
    /**
     * The app-server takes `{threadId, objective?, status?, tokenBudget?}` for set and answers
     * `{goal}`; `thread/goal/get` reads it. `value` carries those fields as the phone sends them.
     */
    async goal(threadId: string, action: "read" | "set" | "clear", value?: JsonValue): Promise<JsonValue> {
      if (action === "read") {
        const result = await options.request("thread/goal/get", { threadId });
        const record = isJsonObject(result) ? result : {};
        return { threadId, goal: record.goal ?? null };
      }
      if (action === "clear") {
        await options.request("thread/goal/clear", { threadId });
        return { threadId, goal: null };
      }
      const patch = isJsonObject(value) ? value : {};
      const params: JsonObject = { threadId };
      if (typeof patch.objective === "string") params.objective = patch.objective;
      if (typeof patch.status === "string") params.status = patch.status;
      if (patch.tokenBudget !== undefined) params.tokenBudget = patch.tokenBudget;
      const result = await options.request("thread/goal/set", params);
      const record = isJsonObject(result) ? result : {};
      return { threadId, goal: record.goal ?? null };
    },
  };
}

/**
 * Codex drives the OAuth flow: it answers `account/login/start` itself (the phone
 * needs the sign-in URL straight from it), and the bridge watches that reply to
 * remember which login is in flight. That record is what `account/status/read`
 * reports as `pending_login`, what `account/login/openOnMac` opens, and what a
 * completed or cancelled flow clears.
 */
export function createAccountActions(options: {
  request: ThreadRequest;
  openOnMac?: (params: JsonObject) => Promise<JsonValue>;
  pendingLogin?: PendingAuthLoginStore;
}): (method: string, params: JsonObject) => Promise<JsonValue> {
  return async (method, params) => {
    switch (method) {
    case "account/login/cancel":
      await options.request("account/login/cancel", params);
      options.pendingLogin?.clear();
      return { cancelled: true };
    case "account/login/complete": {
      // The phone saw the browser call-back (`phodex://auth/gpt/callback?code=…`)
      // and hands it to Codex, which is the side that can exchange the code.
      const loginId = asTrimmedString(params.loginId) || asTrimmedString(params.login_id);
      const callbackUrl =
        asTrimmedString(params.callbackUrl) || asTrimmedString(params.callback_url);
      if (!loginId || !callbackUrl) {
        throw Object.assign(new Error("account/login/complete needs a loginId and a callbackUrl."), {
          errorCode: "missing_login_callback",
        });
      }
      const result = await options.request("account/login/complete", {
        loginId,
        callbackUrl,
      });
      options.pendingLogin?.clear();
      return isJsonObject(result) ? result : { completed: true, loginId };
    }
    case "account/logout":
      await options.request("account/logout", params);
      options.pendingLogin?.clear();
      return { loggedOut: true };
    case "account/login/openOnMac":
      if (!options.openOnMac) {
        throw Object.assign(new Error("Opening the login page needs the Mac runtime."), {
          errorCode: "desktop_unavailable",
        });
      }
      return options.openOnMac(params);
    default:
      throw Object.assign(new Error(`Unsupported account action: ${method}`), {
        errorCode: "account_action_unknown",
      });
    }
  };
}

export interface BridgeSubsystemHandlerOptions {
  threads?: ThreadOperations;
  accountAction?: (method: string, params: JsonObject) => Promise<JsonValue>;
  preferences?: { read(): Promise<JsonObject>; write(value: JsonObject): Promise<void> };
  wakeDisplay?: () => Promise<void>;
  continueOnDesktop?: (threadId: string) => Promise<JsonValue>;
  activity?: (params: JsonObject) => JsonValue;
  /** Followed threads, shared with the session so pushes only cover them. */
  activityFollowers?: ActivityFollowList;
  /** Answers `remodex/activity/read` with the current snapshot. */
  activitySnapshot?: (threadId: string) => JsonValue;
}

/** One handler for the thread/account/activity/desktop families above. */
export function createThreadHandler(options: BridgeSubsystemHandlerOptions): BridgeHandler {
  /** Threads the phone asked to follow: activity is only pushed for these. */
  const subscriptions = options.activityFollowers ?? createActivityFollowList();
  return (request: BridgeRpcRequest, context: BridgeHandlerContext): boolean => {
    const rawMethod = asTrimmedString(request.method);
    const method = METHOD_ALIASES[rawMethod] ?? rawMethod;
    const params = isJsonObject(request.params as JsonValue) ? (request.params as JsonObject) : {};
    const known =
      (THREAD_LOCAL_METHODS as readonly string[]).includes(method) ||
      (ACCOUNT_LOCAL_METHODS as readonly string[]).includes(method) ||
      (ACTIVITY_LOCAL_METHODS as readonly string[]).includes(method) ||
      (DESKTOP_LOCAL_METHODS as readonly string[]).includes(method);
    if (!known) return false;

    const work = (async (): Promise<JsonValue> => {
      if ((THREAD_LOCAL_METHODS as readonly string[]).includes(method)) {
        const threads = options.threads;
        if (!threads) {
          throw Object.assign(new Error(`Thread actions are unavailable: ${method}`), {
            errorCode: "thread_actions_unavailable",
          });
        }
        switch (method) {
        case "thread/archive":
        case "thread/unarchive":
          return threads.archive(requireThreadId(params), method === "thread/archive");
        case "thread/fork":
          return threads.fork(requireThreadId(params), {
            title: asTrimmedString(params.title) || undefined,
          });
        case "thread/generateTitle":
          return threads.generateTitle(requireThreadId(params));
        case "thread/name/set":
          return threads.rename(requireThreadId(params), requireThreadName(params));
        case "thread/turns/list":
          return threads.listTurns(requireThreadId(params), {
            limit: typeof params.limit === "number" ? params.limit : undefined,
            cursor: asTrimmedString(params.cursor) || undefined,
          });
        case "thread/search": {
          const query = asTrimmedString(params.query) || asTrimmedString(params.text);
          return { threads: threads.search(query, asArray(params.threads) ?? []) };
        }
        default: {
          const action = method.endsWith("/clear") ? "clear" : method.endsWith("/set") ? "set" : "read";
          // The phone sends `{objective, status, tokenBudget}` at the top level, not under `goal`.
          const value: JsonObject = isJsonObject(params.goal as JsonValue)
            ? (params.goal as JsonObject)
            : { objective: params.objective, status: params.status, tokenBudget: params.tokenBudget } as JsonObject;
          return threads.goal(requireThreadId(params), action, value);
        }
        }
      }

      if ((ACCOUNT_LOCAL_METHODS as readonly string[]).includes(method)) {
        const action = options.accountAction;
        if (!action) {
          throw Object.assign(new Error("Account actions need the Mac runtime."), {
            errorCode: "account_actions_unavailable",
          });
        }
        return action(method, params);
      }

      if ((ACTIVITY_LOCAL_METHODS as readonly string[]).includes(method)) {
        if (method === "remodex/activity/subscribe") {
          const threadId = asTrimmedString(params.threadId);
          if (!threadId) {
            throw Object.assign(new Error("remodex/activity/subscribe needs a threadId."), {
              errorCode: "missing_thread_id",
            });
          }
          subscriptions.add(threadId);
          return { subscribed: true, threadId, schemaVersion: 1 };
        }
        if (method === "remodex/activity/unsubscribe") {
          const threadId = asTrimmedString(params.threadId);
          if (threadId) subscriptions.remove(threadId);
          return { subscribed: false, threadId, schemaVersion: 1 };
        }
        if (method === "remodex/activity/read") {
          const threadId = asTrimmedString(params.threadId) || asTrimmedString(params.thread_id);
          if (options.activitySnapshot && threadId) return options.activitySnapshot(threadId);
          if (options.activity) return options.activity(params);
          return { items: [], cursor: null };
        }
        if (!options.activity) return { items: [], cursor: null };
        return options.activity(params);
      }

      // desktop/*
      switch (method) {
      case "desktop/preferences/read":
        return options.preferences ? options.preferences.read() : {};
      case "desktop/preferences/write": {
        if (!options.preferences) {
          throw Object.assign(new Error("Desktop preferences need the Mac runtime."), {
            errorCode: "desktop_unavailable",
          });
        }
        const next = isJsonObject(params.preferences as JsonValue) ? (params.preferences as JsonObject) : params;
        await options.preferences.write(next);
        return next;
      }
      case "desktop/continueOnDesktop": {
        if (!options.continueOnDesktop) {
          throw Object.assign(new Error("Continuing on the desktop needs the Mac runtime."), {
            errorCode: "desktop_unavailable",
          });
        }
        return options.continueOnDesktop(requireThreadId(params));
      }
      case "desktop/bridge/updateAndRestart":
        return { restarted: false, reason: "Update the bridge with your package manager, then relaunch it." };
      case "desktop/wakeDisplay":
        if (!options.wakeDisplay) {
          throw Object.assign(new Error("Waking the display needs the Mac runtime."), {
            errorCode: "desktop_unavailable",
          });
        }
        await options.wakeDisplay();
        return { woken: true };
      default:
        return { handoff: "local", available: true };
      }
    })();

    work
      .then((result) => context.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result })))
      .catch((error: unknown) => {
        const code =
          (error as { errorCode?: string }).errorCode ?? "thread_action_failed";
        const message = error instanceof Error ? error.message : String(error);
        context.send(buildErrorResponse(request.id, { code: -32000, message, data: { errorCode: code } }));
      });
    context.track?.(work);
    return true;
  };
}
