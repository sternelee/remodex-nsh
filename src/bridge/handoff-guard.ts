// Handing a task back to the Codex app on this Mac.
//
// The original does three things before it calls `open -a Codex`
// (`phodex-bridge/src/desktop-ipc-live-owner.js:1998`): it checks that Codex
// still has the thread loaded, refuses while a run is active, then
// `thread/unsubscribe`s and polls until the thread is really released — because
// the app cannot take over a thread whose rollout writer this bridge still
// holds. While that happens, any phone request that would change the thread is
// refused with `handoff_in_progress`, so the two sides never write at once.

import { asArray, asTrimmedString, isJsonObject } from "../core/json";
import type { JsonObject, JsonValue } from "../core/json";

export const HANDOFF_WRITER_WAIT_MS = 4_000;
export const HANDOFF_WRITER_POLL_MS = 60;

export interface HandoffRequestOptions {
  timeoutMs?: number;
}

export interface DesktopHandoffOptions {
  request: (method: string, params: JsonObject, options?: HandoffRequestOptions) => Promise<JsonValue>;
  /**
   * Opens the desktop app. Optional so the router can take the guard alone
   * (it only needs `isThreadHandoffInProgress`).
   */
  openDesktop?: () => Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  writerWaitMs?: number;
  pollMs?: number;
}

export interface DesktopHandoffController {
  /** True while this thread is between "phone" and "desktop". */
  isThreadHandoffInProgress(threadId: string): boolean;
  /** Releases the thread, then runs `open`; reentrant calls are refused. */
  withThreadHandoff<T>(threadId: string, open: () => Promise<T>): Promise<T>;
  /** Lets the desktop app take the task, then reports the thread id. */
  continueOnDesktop(threadId: string): Promise<JsonObject>;
}

export function handoffError(errorCode: string, message: string): Error {
  return Object.assign(new Error(message), { errorCode });
}

const THREAD_READ_SUFFIX = /\/(?:read|list|get)$/;

/**
 * Which phone requests must wait: anything that runs a turn, starts a review, or
 * mutates a thread. Reads (`thread/read`, `thread/list`, `thread/goal/get`) stay
 * allowed, exactly like the original's regex.
 */
export function isDesktopHandoffMutation(method: string | null | undefined): boolean {
  if (!method) return false;
  if (method.startsWith("turn/")) return true;
  if (method === "review/start") return true;
  return method.startsWith("thread/") && !THREAD_READ_SUFFIX.test(method);
}

export function createDesktopHandoffController(options: DesktopHandoffOptions): DesktopHandoffController {
  const now = options.now ?? (() => Date.now());
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const writerWaitMs = options.writerWaitMs ?? HANDOFF_WRITER_WAIT_MS;
  const pollMs = options.pollMs ?? HANDOFF_WRITER_POLL_MS;
  const inHandoff = new Set<string>();

  async function releaseWriter(threadId: string): Promise<void> {
    const deadline = now() + writerWaitMs;
    const request = (method: string, params: JsonObject): Promise<JsonValue> =>
      options.request(method, params, { timeoutMs: Math.max(1, deadline - now()) });

    async function isLoaded(): Promise<boolean> {
      const result = await request("thread/loaded/list", {});
      const ids = asArray(isJsonObject(result) ? result.data : null);
      if (ids.length === 0 && !isJsonObject(result)) {
        throw new Error("Invalid loaded-thread list");
      }
      return ids.some((entry) => asTrimmedString(entry) === threadId);
    }

    try {
      // Not loaded here: Codex already let go, so nothing to release.
      if (!(await isLoaded())) return;
      const read = await request("thread/read", { threadId, includeTurns: false });
      const thread = isJsonObject(read) ? read.thread : null;
      const loadedId = isJsonObject(thread) ? asTrimmedString(thread.id) : "";
      if (loadedId !== threadId) throw new Error("Invalid loaded thread metadata");
      const status = isJsonObject(thread) && isJsonObject(thread.status) ? thread.status : null;
      if (asTrimmedString(status?.type) === "active") {
        throw handoffError("handoff_thread_busy", "Wait for this run to finish, then try again.");
      }
      await request("thread/unsubscribe", { threadId });
      while (now() < deadline) {
        if (!(await isLoaded())) return;
        const delay = Math.min(pollMs, deadline - now());
        if (delay > 0) await sleep(delay);
      }
    } catch (error) {
      const code = (error as { errorCode?: string }).errorCode;
      if (code) throw error;
      if ((error as { code?: number }).code === -32601) {
        throw handoffError(
          "handoff_writer_release_unsupported",
          "Update the Codex CLI to hand this chat to Desktop."
        );
      }
      throw handoffError(
        "handoff_writer_release_failed",
        "Could not verify that Remodex released this chat. Reopen it in Remodex and try again."
      );
    }

    throw handoffError(
      "handoff_writer_release_failed",
      "Codex is still holding this chat. Close any other view of it, wait for running work to finish, and try again."
    );
  }

  async function withThreadHandoff<T>(threadId: string, open: () => Promise<T>): Promise<T> {
    if (inHandoff.has(threadId)) {
      throw handoffError("handoff_in_progress", "This chat is already being handed off to Codex Desktop.");
    }
    inHandoff.add(threadId);
    try {
      await releaseWriter(threadId);
      return await open();
    } finally {
      inHandoff.delete(threadId);
    }
  }

  return {
    isThreadHandoffInProgress: (threadId) => inHandoff.has(threadId),
    withThreadHandoff,
    async continueOnDesktop(threadId: string): Promise<JsonObject> {
      return withThreadHandoff(threadId, async () => {
        await options.openDesktop?.();
        return { success: true, threadId, handedOff: true };
      });
    },
  };
}
