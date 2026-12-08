// Phone-side Activity mirror: the bridge pushes bounded per-thread activity
// (`remodex/activity/updated`) for the threads this phone follows, so the task
// list can say "running / waiting on you / failed" without loading a timeline.

import { asArray, asNumber, asTrimmedString, isJsonObject } from "../core/json";

export const ACTIVITY_SCHEMA_VERSION = 1;

export type ActivityRuntime = "active" | "idle" | "systemError" | "unknown";

export interface PhoneActivityEntry {
  threadId: string;
  runtime: ActivityRuntime;
  title: string;
  cwd: string;
  activeTurnIds: string[];
  runningWithoutTurnId: boolean;
  runningStartedAtMs: number | null;
  approvalRequired: boolean;
  approvalRequestCount: number;
  userInputRequired: boolean;
  userInputRequestCount: number;
  lastOutcome: "completed" | "failed" | "interrupted" | null;
  latestKind: string;
  latestLabel: string;
  freshness: "current" | "stale";
}

export interface PhoneActivityDelta {
  schemaVersion: number;
  epoch: string;
  baseRevision: number;
  revision: number;
  upserts: PhoneActivityEntry[];
  removedThreadIds: string[];
  /** A full snapshot (the answer to `subscribe`), not an incremental frame. */
  snapshot: boolean;
}

function runtimeOf(value: unknown): ActivityRuntime {
  const token = asTrimmedString(value).toLowerCase().replace(/[\s_-]+/g, "");
  if (token === "active" || token === "running" || token === "inprogress") return "active";
  if (token === "idle") return "idle";
  if (token === "systemerror" || token === "error" || token === "failed") return "systemError";
  return "unknown";
}

function latestItemOf(value: unknown): { kind: string; label: string } {
  // The bridge nests the item descriptor; accept a flat spelling too.
  const item = isJsonObject(value) ? value : null;
  if (item) {
    return {
      kind: asTrimmedString(item.kind) || asTrimmedString(item.type),
      label: asTrimmedString(item.label) || asTrimmedString(item.title),
    };
  }
  return { kind: "", label: asTrimmedString(value) };
}

function outcomeOf(value: unknown): PhoneActivityEntry["lastOutcome"] {
  const token = asTrimmedString(value).toLowerCase();
  if (token === "completed" || token === "failed" || token === "interrupted") return token;
  return null;
}

export function activityEntryFrom(value: unknown): PhoneActivityEntry | null {
  if (!isJsonObject(value)) return null;
  const threadId = asTrimmedString(value.threadId) || asTrimmedString(value.thread_id);
  if (!threadId) return null;
  const outcome = isJsonObject(value.lastOutcome) ? value.lastOutcome : null;
  const latest = latestItemOf(value.latestItem);
  return {
    threadId,
    runtime: runtimeOf(value.runtime),
    title: asTrimmedString(value.title),
    cwd: asTrimmedString(value.cwd),
    activeTurnIds: asArray(value.activeTurnIds).map((id) => asTrimmedString(id)).filter(Boolean),
    runningWithoutTurnId: value.runningWithoutTurnId === true,
    runningStartedAtMs: asNumber(value.runningStartedAtMs),
    approvalRequired: value.approvalRequired === true,
    approvalRequestCount: asNumber(value.approvalRequestCount) ?? 0,
    userInputRequired: value.userInputRequired === true,
    userInputRequestCount: asNumber(value.userInputRequestCount) ?? 0,
    lastOutcome: outcome ? outcomeOf(outcome.outcome) : null,
    latestKind: latest.kind,
    latestLabel: latest.label,
    freshness: asTrimmedString(value.freshness) === "stale" ? "stale" : "current",
  };
}

/** Decodes both the subscribe snapshot and the incremental `updated` frame. */
export function activityDeltaFrom(params: unknown): PhoneActivityDelta | null {
  if (!isJsonObject(params)) return null;
  const snapshot = Array.isArray(params.entries);
  const upserts = asArray(snapshot ? params.entries : params.upserts)
    .map(activityEntryFrom)
    .filter((entry): entry is PhoneActivityEntry => entry !== null);
  const removed = asArray(params.removedThreadIds)
    .map((id) => asTrimmedString(id))
    .filter(Boolean);
  return {
    schemaVersion: asNumber(params.schemaVersion) ?? ACTIVITY_SCHEMA_VERSION,
    epoch: asTrimmedString(params.epoch),
    baseRevision: asNumber(params.baseRevision) ?? 0,
    revision: asNumber(params.revision) ?? 0,
    upserts,
    removedThreadIds: removed,
    snapshot: snapshot,
  };
}

export interface ActivityMirror {
  /** Applies a frame; `resync` is true when the phone must re-subscribe. */
  ingest(params: unknown): { applied: boolean; resync: boolean };
  entry(threadId: string): PhoneActivityEntry | null;
  entries(): PhoneActivityEntry[];
  /** Merges a decoded frame, for tests and for the preview controller. */
  merge(delta: PhoneActivityDelta): void;
  forget(threadId: string): void;
  reset(): void;
  revision(): number;
  epoch(): string;
}

export function createActivityMirror(): ActivityMirror {
  let epoch = "";
  let revision = 0;
  let entries = new Map<string, PhoneActivityEntry>();

  function merge(delta: PhoneActivityDelta): void {
    if (delta.epoch && delta.epoch !== epoch) {
      // A new epoch means the bridge restarted: nothing we hold is valid.
      epoch = delta.epoch;
      entries = new Map();
    } else if (delta.epoch) {
      epoch = delta.epoch;
    }
    for (const entry of delta.upserts) entries.set(entry.threadId, entry);
    for (const threadId of delta.removedThreadIds) entries.delete(threadId);
    revision = delta.revision;
  }

  return {
    ingest(params: unknown): { applied: boolean; resync: boolean } {
      const delta = activityDeltaFrom(params);
      if (!delta) return { applied: false, resync: false };
      if (!delta.snapshot && delta.epoch && delta.epoch === epoch && delta.baseRevision !== revision) {
        // A missed frame is unrecoverable by patching: ask for the snapshot.
        return { applied: false, resync: true };
      }
      merge(delta);
      return { applied: true, resync: false };
    },
    entry: (threadId: string) => entries.get(threadId) ?? null,
    entries: () => [...entries.values()],
    merge,
    forget(threadId: string): void {
      entries.delete(threadId);
    },
    reset(): void {
      entries = new Map();
      revision = 0;
      epoch = "";
    },
    revision: () => revision,
    epoch: () => epoch,
  };
}

/** The one word the task list puts next to a row, or null when it is quiet. */
export function activityBadge(entry: PhoneActivityEntry | null): string | null {
  if (!entry) return null;
  if (entry.approvalRequired) return "Needs approval";
  if (entry.userInputRequired) return "Needs input";
  if (entry.runtime === "active") {
    return entry.latestLabel ? entry.latestLabel : "Running";
  }
  if (entry.runtime === "systemError") return "Error";
  if (entry.lastOutcome === "failed") return "Failed";
  if (entry.lastOutcome === "interrupted") return "Stopped";
  return null;
}

/** Rows keep "running" visible even before the first item arrives. */
export function activityIsRunning(entry: PhoneActivityEntry | null): boolean {
  return entry?.runtime === "active";
}

export function activityBadgeTone(entry: PhoneActivityEntry | null): "warn" | "danger" | "muted" {
  if (entry?.approvalRequired || entry?.userInputRequired) return "warn";
  if (entry?.runtime === "systemError" || entry?.lastOutcome === "failed") return "danger";
  return "muted";
}

/** How long the run has been going, when the bridge reported a start. */
export function activityRunningLabel(entry: PhoneActivityEntry | null, now: number): string {
  if (!entry || entry.runtime !== "active") return "";
  const startedAt = entry.runningStartedAtMs;
  if (startedAt === null) return "";
  const seconds = Math.max(0, Math.round((now - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

/**
 * The sidebar sorts on a coarser signal than the row's badge: a task waiting
 * for the user outranks one that merely finished, which outranks one that is
 * still writing.
 */
export function sidebarBadgeFromActivity(
  entry: PhoneActivityEntry | null,
): "running" | "waitingOnUser" | "ready" | "failed" | null {
  if (!entry) return null;
  if (entry.approvalRequired || entry.userInputRequired) return "waitingOnUser";
  if (entry.lastOutcome === "completed") return "ready";
  if (entry.lastOutcome === "failed") return "failed";
  if (entry.runtime === "active") return "running";
  if (entry.runtime === "systemError") return "failed";
  return null;
}
