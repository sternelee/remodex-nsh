// Activity mirror: the bridge pushes bounded per-thread activity so the phone
// can show "running / waiting on you / failed" without a timeline.

import { test, expect } from "nsh/test";
import {
  ACTIVITY_SCHEMA_VERSION,
  activityBadge,
  activityBadgeTone,
  activityDeltaFrom,
  activityEntryFrom,
  activityIsRunning,
  activityRunningLabel,
  createActivityMirror,
} from "../src/ui/phone-activity";

const entry = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  threadId: "t-1",
  runtime: "active",
  title: "Fix the relay",
  cwd: "/repo",
  activeTurnIds: ["turn-1"],
  freshness: "current",
  ...overrides,
});

test("an entry decodes the bridge's activity shape", () => {
  const decoded = activityEntryFrom({
    threadId: "t-1",
    runtime: "systemError",
    title: "Chat",
    cwd: "/repo",
    activeTurnIds: ["turn-1"],
    runningStartedAtMs: 1_700_000_000_000,
    approvalRequired: true,
    approvalRequestCount: 2,
    lastOutcome: { outcome: "failed" },
    latestItem: { kind: "command", label: "Running command" },
    freshness: "stale",
  });
  expect(decoded?.runtime).toBe("systemError");
  expect(decoded?.approvalRequestCount).toBe(2);
  expect(decoded?.lastOutcome).toBe("failed");
  expect(decoded?.latestLabel).toBe("Running command");
  expect(decoded?.freshness).toBe("stale");
  expect(decoded?.runningStartedAtMs).toBe(1_700_000_000_000);
  expect(activityEntryFrom({ runtime: "active" })).toBe(null);
  expect(activityEntryFrom(null)).toBe(null);
});

test("snapshots and incremental frames decode the same way", () => {
  const snapshot = activityDeltaFrom({
    schemaVersion: ACTIVITY_SCHEMA_VERSION,
    epoch: "e-1",
    revision: 4,
    coverage: "observedThreads",
    entries: [entry(), entry({ threadId: "t-2", runtime: "idle" })],
  });
  expect(snapshot?.snapshot).toBe(true);
  expect(snapshot?.upserts.length).toBe(2);
  expect(snapshot?.revision).toBe(4);

  const update = activityDeltaFrom({
    schemaVersion: 1,
    epoch: "e-1",
    baseRevision: 4,
    revision: 5,
    upserts: [entry()],
    removedThreadIds: ["t-9", ""],
  });
  expect(update?.snapshot).toBe(false);
  expect(update?.baseRevision).toBe(4);
  expect(update?.removedThreadIds.join(",")).toBe("t-9");
  expect(activityDeltaFrom(null)).toBe(null);
});

test("the mirror merges frames, drops removals and resets on a new epoch", () => {
  const mirror = createActivityMirror();
  mirror.merge({ schemaVersion: 1, epoch: "e-1", baseRevision: 0, revision: 2, snapshot: true, upserts: [activityEntryFrom(entry())!, activityEntryFrom(entry({ threadId: "t-2" }))!], removedThreadIds: [] });
  expect(mirror.entries().length).toBe(2);
  expect(mirror.revision()).toBe(2);

  mirror.merge({ schemaVersion: 1, epoch: "e-1", baseRevision: 2, revision: 3, snapshot: false, upserts: [activityEntryFrom(entry({ threadId: "t-2", runtime: "idle" }))!], removedThreadIds: ["t-1"] });
  expect(mirror.entry("t-1")).toBe(null);
  expect(mirror.entry("t-2")?.runtime).toBe("idle");
  expect(mirror.revision()).toBe(3);

  // A restarted bridge invalidates everything the phone held.
  mirror.merge({ schemaVersion: 1, epoch: "e-2", baseRevision: 3, revision: 1, snapshot: false, upserts: [], removedThreadIds: [] });
  expect(mirror.entries().length).toBe(0);
  expect(mirror.epoch()).toBe("e-2");
});

test("a gap in revisions asks for a resubscribe instead of patching", () => {
  const mirror = createActivityMirror();
  const first = mirror.ingest({ schemaVersion: 1, epoch: "e-1", revision: 3, entries: [entry()] });
  expect(first.applied).toBe(true);
  expect(first.resync).toBe(false);
  expect(mirror.revision()).toBe(3);

  const contiguous = mirror.ingest({ schemaVersion: 1, epoch: "e-1", baseRevision: 3, revision: 4, upserts: [entry({ runtime: "idle" })] });
  expect(contiguous.applied).toBe(true);
  expect(contiguous.resync).toBe(false);
  expect(mirror.entry("t-1")?.runtime).toBe("idle");

  // The mirror now sits at revision 4; a frame based on 3 means one was lost.
  const gapped = mirror.ingest({ schemaVersion: 1, epoch: "e-1", baseRevision: 3, revision: 9, upserts: [entry()] });
  expect(gapped.applied).toBe(false);
  expect(gapped.resync).toBe(true);
  expect(mirror.entry("t-1")?.runtime).toBe("idle");

  expect(mirror.ingest("nonsense").applied).toBe(false);
});

test("badges say what the row is doing and how urgent it is", () => {
  expect(activityBadge(null)).toBe(null);
  expect(activityBadge(activityEntryFrom(entry({ latestLabel: "" })))).toBe("Running");
  expect(activityBadge(activityEntryFrom(entry({ latestItem: { kind: "command", label: "Running command" } })))).toBe("Running command");
  expect(activityBadge(activityEntryFrom(entry({ approvalRequired: true })))).toBe("Needs approval");
  expect(activityBadge(activityEntryFrom(entry({ userInputRequired: true })))).toBe("Needs input");
  expect(activityBadge(activityEntryFrom(entry({ runtime: "systemError" })))).toBe("Error");
  expect(activityBadge(activityEntryFrom(entry({ runtime: "idle", lastOutcome: { outcome: "interrupted" } })))).toBe("Stopped");
  expect(activityBadge(activityEntryFrom(entry({ runtime: "idle" })))).toBe(null);

  expect(activityBadgeTone(activityEntryFrom(entry({ approvalRequired: true })))).toBe("warn");
  expect(activityBadgeTone(activityEntryFrom(entry({ runtime: "systemError" })))).toBe("danger");
  expect(activityBadgeTone(activityEntryFrom(entry()))).toBe("muted");
  expect(activityIsRunning(activityEntryFrom(entry()))).toBe(true);
  expect(activityIsRunning(activityEntryFrom(entry({ runtime: "idle" })))).toBe(false);
});

test("the running label counts up from the run's start", () => {
  const started = activityEntryFrom(entry({ runningStartedAtMs: 1_000_000 }));
  expect(activityRunningLabel(started, 1_030_000)).toBe("30s");
  expect(activityRunningLabel(started, 1_000_000 + 125_000)).toBe("2m 5s");
  expect(activityRunningLabel(started, 999_000)).toBe("0s");
  expect(activityRunningLabel(activityEntryFrom(entry({ runtime: "idle" })), 1_000_000)).toBe("");
  expect(activityRunningLabel(activityEntryFrom(entry()), 1_000_000)).toBe("");
});
