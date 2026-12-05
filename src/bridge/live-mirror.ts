// Mirrors phodex-bridge/src/rollout-live-mirror.js: while a desktop-owned thread is
// running, stream its rollout tail to the phone so both sides show one conversation.

import type { JsonValue } from "../core/json";
import { fromUtf8 } from "../core/encoding";
import { asTrimmedString, isJsonObject } from "../core/json";
import { appendNewMessages, parseRolloutHistory, type HistoryMessage } from "./history";
import type { RolloutFileSystem } from "./rollout";

export const LIVE_MIRROR_INTERVAL_MS = 1_500;
export const LIVE_MIRROR_TAIL_BYTES = 256 * 1024;
export const LIVE_MIRROR_NOTIFICATION = "remodex/history/appended";
export const LIVE_MIRROR_STATUS_NOTIFICATION = "remodex/liveMirror/status";

export type LiveMirrorFileSystem = RolloutFileSystem;

export interface LiveMirrorOptions {
  sessionsRoot: string;
  fs: LiveMirrorFileSystem;
  /** Sends one notification to the phone. */
  notify(method: string, params: JsonValue): void;
  now?: () => number;
  intervalMs?: number;
  schedule?: (callback: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
  tailBytes?: number;
}

export interface LiveMirror {
  /** Starts mirroring a thread; the newest rollout file for it is followed. */
  watch(threadId: string): Promise<boolean>;
  unwatch(threadId: string): void;
  watching(): string[];
  /** One poll over every watched thread; tests call it directly. */
  poll(): Promise<void>;
  stop(): void;
  status(): { watching: string[]; lastPollAt: number | null; failures: number };
}

/**
 * Reads the newest rollout file for a thread and emits only unseen messages.
 * The desktop app writes these files, so the phone sees desktop turns without IPC.
 */
export function createLiveMirror(options: LiveMirrorOptions): LiveMirror {
  const now = options.now ?? (() => Date.now());
  const intervalMs = options.intervalMs ?? LIVE_MIRROR_INTERVAL_MS;
  const tailBytes = options.tailBytes ?? LIVE_MIRROR_TAIL_BYTES;
  const schedule = options.schedule ?? ((callback, ms) => setTimeout(callback, ms));
  const cancel = options.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const watched = new Map<string, { known: Set<string>; path: string | null; offset: number }>();
  let timer: unknown = null;
  let lastPollAt: number | null = null;
  let failures = 0;
  let stopped = false;

  async function findRollout(threadId: string): Promise<{ path: string; mtimeMs: number } | null> {
    const files = await options.fs.listRolloutFiles(options.sessionsRoot);
    const matches = files.filter((file) => file.path.includes(threadId));
    if (!matches.length) return null;
    matches.sort((left, right) => right.mtimeMs - left.mtimeMs);
    return matches[0] ?? null;
  }

  async function pollThread(threadId: string): Promise<void> {
    const entry = watched.get(threadId);
    if (!entry) return;
    const rollout = await findRollout(threadId);
    if (!rollout) return;
    const text = fromUtf8(await options.fs.readTail(rollout.path, tailBytes));
    const parsed = parseRolloutHistory(text, { fallbackNow: now() });
    const fresh = appendNewMessages(entry.known, parsed.messages);
    entry.path = rollout.path;
    if (!fresh.length) return;
    options.notify(LIVE_MIRROR_NOTIFICATION, {
      threadId,
      rolloutPath: rollout.path,
      messages: fresh as unknown as JsonValue,
    });
  }

  async function poll(): Promise<void> {
    if (stopped) return;
    lastPollAt = now();
    for (const threadId of [...watched.keys()]) {
      try {
        await pollThread(threadId);
      } catch (error) {
        failures += 1;
        options.notify(LIVE_MIRROR_STATUS_NOTIFICATION, {
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    scheduleNext();
  }

  function scheduleNext(): void {
    if (stopped || timer !== null) return;
    if (!watched.size) return;
    timer = schedule(() => {
      timer = null;
      void poll();
    }, intervalMs);
  }

  return {
    async watch(threadId: string): Promise<boolean> {
      const normalized = asTrimmedString(threadId);
      if (!normalized) return false;
      if (!watched.has(normalized)) {
        watched.set(normalized, { known: new Set<string>(), path: null, offset: 0 });
      }
      const rollout = await findRollout(normalized);
      if (!rollout) {
        watched.delete(normalized);
        return false;
      }
      // Seed the seen-set so a watch does not replay the whole backlog.
      const existing = fromUtf8(await options.fs.readTail(rollout.path, tailBytes));
      const seeded = parseRolloutHistory(existing, { fallbackNow: now() });
      watched.set(normalized, {
        known: new Set(seeded.messages.map((message) => message.id)),
        path: rollout.path,
        offset: seeded.totalLines,
      });
      scheduleNext();
      return true;
    },
    unwatch(threadId: string): void {
      watched.delete(threadId);
      if (!watched.size && timer !== null) {
        cancel(timer);
        timer = null;
      }
    },
    watching: () => [...watched.keys()],
    poll,
    stop(): void {
      stopped = true;
      if (timer !== null) {
        cancel(timer);
        timer = null;
      }
    },
    status: () => ({ watching: [...watched.keys()], lastPollAt, failures }),
  };
}

/** Extracts the thread id a rollout path belongs to (rollout-<ts>-<id>.jsonl). */
export function threadIdFromRolloutPath(path: string): string | null {
  const name = path.split("/").pop() ?? "";
  const uuid = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(name);
  if (uuid) return uuid[1] ?? null;
  const stem = name.replace(/\.jsonl$/i, "");
  const parts = stem.split("-");
  const tail = parts[parts.length - 1] ?? "";
  return tail.length >= 8 ? tail : null;
}

export function isHistoryNotification(value: JsonValue): boolean {
  if (!isJsonObject(value)) return false;
  return asTrimmedString(value.method) === LIVE_MIRROR_NOTIFICATION;
}

export type { HistoryMessage };
