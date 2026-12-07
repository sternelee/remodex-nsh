// Activity projection: the phone asks "is this chat running, waiting on me, or
// done" without subscribing to the whole timeline.

import { test, expect } from "nsh/test";
import {
  ACTIVITY_UPDATED_METHOD,
  createActivityFollowList,
  ACTIVITY_SCHEMA_VERSION,
  activityThreadId,
  activityUpdatedParams,
  createActivityDelivery,
  createThreadActivityProjector,
  normalizeActivityOutcome,
  normalizeActivityRuntime,
} from "../src/bridge/activity";
import { createBridgeSession } from "../src/bridge/session";
import { createThreadHandler } from "../src/bridge/threads";
import { generateDeviceIdentity } from "../src/secure/keys";
import { startPhoneHandshake, finishPhoneHandshake, createPhoneChannel, buildResumeState } from "../src/secure/phone";
import type { PairingPayload } from "../src/secure/protocol";
import type { RelaySocketLike } from "../src/relay/client";

const notification = (method: string, params: Record<string, unknown>): Record<string, unknown> => ({
  jsonrpc: "2.0",
  method,
  params,
});

test("activity statuses and outcomes normalise the spellings Codex ships", () => {
  expect(normalizeActivityRuntime({ type: "inProgress" })).toBe("active");
  expect(normalizeActivityRuntime("system_error")).toBe("systemError");
  expect(normalizeActivityRuntime("idle")).toBe("idle");
  expect(normalizeActivityRuntime(undefined)).toBe("unknown");
  expect(normalizeActivityOutcome("interrupted")).toBe("interrupted");
  expect(normalizeActivityOutcome("failed")).toBe("failed");
  expect(normalizeActivityOutcome("success")).toBe("completed");
  expect(normalizeActivityOutcome("weird")).toBe("");
  expect(normalizeActivityOutcome("completed", { message: "boom" })).toBe("failed");
});

test("a thread id is read from every spelling Codex uses", () => {
  expect(activityThreadId(notification("turn/started", { threadId: "t-1" }))).toBe("t-1");
  expect(activityThreadId(notification("turn/started", { thread_id: "t-2" }))).toBe("t-2");
  expect(activityThreadId(notification("turn/started", { conversationId: "t-3" }))).toBe("t-3");
  expect(activityThreadId(notification("turn/started", { thread: { id: "t-4" } }))).toBe("t-4");
  expect(activityThreadId(notification("turn/started", {}))).toBe("");
});

test("a turn projects as running until it settles, then keeps its outcome", () => {
  const projector = createThreadActivityProjector();
  const started = projector.observe(notification("thread/started", {
    threadId: "t-1",
    thread: { id: "t-1", name: "Fix the relay", cwd: "/repo", status: { type: "idle" } },
  }));
  expect(started && "entry" in started ? started.entry.runtime : "").toBe("idle");
  expect(started && "entry" in started ? started.entry.title : "").toBe("Fix the relay");

  const running = projector.observe(notification("turn/started", {
    threadId: "t-1",
    turn: { id: "turn-1", startedAt: 1_700_000_000 },
  }));
  expect(running && "entry" in running ? running.entry.runtime : "").toBe("active");
  expect(running && "entry" in running ? running.entry.activeTurnIds.join(",") : "").toBe("turn-1");

  // A replayed "active" after the turn ended must not resurrect the run.
  const done = projector.observe(notification("turn/completed", {
    threadId: "t-1",
    turn: { id: "turn-1", status: "completed", completedAt: 1_700_000_060 },
  }));
  const settled = done && "entry" in done ? done.entry : null;
  expect(settled?.runtime).toBe("idle");
  expect((settled?.activeTurnIds ?? []).length).toBe(0);
  expect(settled?.lastOutcome?.outcome).toBe("completed");

  expect(projector.observe(notification("turn/started", {
    threadId: "t-1",
    turn: { id: "turn-1" },
  }))).toBe(null);
  expect(projector.get("t-1")?.runtime).toBe("idle");
});

test("approvals and user-input requests keep a thread in the attention state", () => {
  const projector = createThreadActivityProjector();
  projector.observe(notification("turn/started", { threadId: "t-1", turn: { id: "turn-1" } }));
  const approval = projector.observe({
    ...notification("item/commandExecution/requestApproval", { threadId: "t-1" }),
    id: 41,
  });
  const entry = approval && "entry" in approval ? approval.entry : null;
  expect(entry?.runtime).toBe("active");
  expect(entry?.approvalRequired).toBe(true);
  expect(entry?.approvalRequestCount).toBe(1);

  const resolved = projector.observe(notification("serverRequest/resolved", { requestId: 41 }));
  const cleared = resolved && "entry" in resolved ? resolved.entry : null;
  expect(cleared?.approvalRequired).toBe(undefined);
  expect(cleared?.approvalRequestCount).toBe(undefined);

  projector.observe({
    ...notification("item/tool/requestUserInput", { threadId: "t-1" }),
    id: 42,
  });
  expect(projector.get("t-1")?.userInputRequired).toBe(true);
  // Completing the turn drops every request it was waiting on.
  projector.observe(notification("turn/completed", { threadId: "t-1", turn: { id: "turn-1", status: "completed" } }));
  expect(projector.get("t-1")?.userInputRequired).toBe(undefined);
});

test("item lifecycle and thread removal shape the entry", () => {
  const projector = createThreadActivityProjector();
  projector.observe(notification("turn/started", { threadId: "t-1", turn: { id: "turn-1" } }));
  const item = projector.observe(notification("item/started", {
    threadId: "t-1",
    turnId: "turn-1",
    item: { id: "i-1", type: "commandExecution" },
  }));
  const started = item && "entry" in item ? item.entry : null;
  expect(started?.latestItem?.kind).toBe("command");
  expect(started?.latestItem?.label).toBe("Running command");

  // A user message is not activity worth showing.
  expect(projector.observe(notification("item/started", {
    threadId: "t-1",
    turnId: "turn-1",
    item: { id: "i-2", type: "userMessage" },
  }))).toBe(null);

  const closed = projector.observe(notification("thread/closed", { threadId: "t-1" }));
  expect(closed && "entry" in closed ? closed.entry.freshness : "").toBe("stale");

  const removed = projector.observe(notification("thread/archived", { threadId: "t-1" }));
  expect(removed && "removedThreadId" in removed ? removed.removedThreadId : "").toBe("t-1");
  expect(projector.get("t-1")).toBe(null);
});

test("delivery coalesces busy deltas but flushes attention changes at once", () => {
  interface Frame {
    baseRevision: number;
    revision: number;
    upserts: Array<{ threadId: string }>;
    removedThreadIds: string[];
  }
  const frames: Frame[] = [];
  const timers: Array<() => void> = [];
  const delivery = createActivityDelivery({
    send: (frame) => frames.push(frame),
    schedule: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    cancel: () => undefined,
  });
  const projector = createThreadActivityProjector();

  // Nothing is delivered before the phone follows a thread.
  delivery.ingest(projector.observe(notification("turn/started", { threadId: "t-1", turn: { id: "turn-1" } })));
  expect(frames.length).toBe(0);

  const snapshot = delivery.subscribe();
  expect(snapshot.ordered.length).toBe(1);
  expect(delivery.revision()).toBe(1);
  expect(delivery.isSubscribed()).toBe(true);

  // Following starts delivery: the first follow hands over what is known.
  delivery.setFollows(["t-1", "t-2"]);
  delivery.flush();
  expect(frames.length).toBe(1);
  expect(frames[0].upserts[0].threadId).toBe("t-1");

  // Starting a run is urgent: the phone sees it without waiting for the timer.
  delivery.ingest(projector.observe(notification("turn/started", { threadId: "t-2", turn: { id: "turn-2" } })));
  expect(frames.length).toBe(2);
  expect(frames[1].upserts[0].threadId).toBe("t-2");
  expect(frames[1].revision).toBe(2);

  // Title chatter is not urgent: it waits for the coalescing window.
  delivery.ingest(projector.observe(notification("thread/name/updated", { threadId: "t-1", threadName: "Renamed" })));
  expect(frames.length).toBe(2);
  // The coalescing window was scheduled when the phone started following.
  expect(timers.length).toBe(2);
  timers[timers.length - 1]();
  expect(frames.length).toBe(3);
  expect(frames[2].upserts[0].threadId).toBe("t-1");

  // Unfollowing the last thread stops delivery and forgets the pending batch.
  delivery.setFollows([]);
  delivery.ingest(projector.observe(notification("thread/archived", { threadId: "t-2" })));
  expect(frames.length).toBe(3);
  expect(delivery.isSubscribed()).toBe(false);
});

test("the pushed payload carries schema, epoch and revisions", () => {
  const params = activityUpdatedParams(
    {
      baseRevision: 3,
      revision: 5,
      upserts: [
        {
          threadId: "t-1",
          source: "app-server",
          runtime: "active",
          activeTurnIds: ["turn-1"],
          freshness: "current",
          sourceGeneration: 1,
        },
      ],
      removedThreadIds: ["t-9"],
    },
    "epoch-1",
  );
  expect(params.schemaVersion).toBe(ACTIVITY_SCHEMA_VERSION);
  expect(params.epoch).toBe("epoch-1");
  expect(params.baseRevision).toBe(3);
  expect(params.revision).toBe(5);
  expect((params.upserts as unknown[]).length).toBe(1);
  expect((params.removedThreadIds as unknown[])[0]).toBe("t-9");
  expect(ACTIVITY_UPDATED_METHOD).toBe("remodex/activity/updated");
});

test("subscribe answers with the schema version and shares the follow list", async () => {
  const followList = createActivityFollowList();
  const handler = createThreadHandler({
    threads: undefined,
    activityFollowers: followList,
  });
  const results: unknown[] = [];
  const context = {
    send: (text: string) => {
      results.push(JSON.parse(text));
    },
    forwardToCodex: () => undefined,
    bridgeVersion: "4.0.0",
    now: () => 1,
  } as never;
  handler({ id: 1, method: "remodex/activity/subscribe", params: { threadId: "t-1" } } as never, context);
  await Promise.resolve();
  await Promise.resolve();
  expect(followList.has("t-1")).toBe(true);
  expect((results[0] as { result: { schemaVersion: number } }).result.schemaVersion).toBe(1);

  handler({ id: 2, method: "remodex/activity/unsubscribe", params: { threadId: "t-1" } } as never, context);
  await Promise.resolve();
  await Promise.resolve();
  expect(followList.has("t-1")).toBe(false);
});

test("the session pushes activity for followed threads only", async () => {
  const macIdentity = (await generateDeviceIdentity("dev_mac_activity")).identity;
  const phoneIdentity = (await generateDeviceIdentity("dev_phone_activity")).identity;
  const toPhone: string[] = [];
  const codexSent: string[] = [];
  const codexHandler: { current: ((raw: string) => void) | null } = { current: null };
  const frames: Array<{ kind: string; text: string }> = [];
  const followList = createActivityFollowList();

  const session = createBridgeSession({
    sessionId: "sess-activity",
    relayUrl: "wss://relay.example.com",
    displayName: "Mac",
    identity: macIdentity,
    codex: {
      send: (text: string) => codexSent.push(text),
      onMessage: (handler: (raw: string) => void) => {
        codexHandler.current = handler;
      },
    },
    connector: (): Promise<RelaySocketLike> => Promise.resolve({
      write: (data: string) => {
        toPhone.push(data);
        frames.push({ kind: "wire", text: data });
        return Promise.resolve();
      },
      read: () => new Promise<string | Uint8Array | null>(() => undefined),
      close: () => Promise.resolve(),
      closeCode: 1000,
      closeReason: "",
    }),
    account: { readStatus: () => Promise.resolve(null) },
    now: () => 1_700_000_000_000,
    activityFollowers: followList,
  });
  session.start();

  const pairing = JSON.parse(session.pairingPayloadText()) as PairingPayload;
  const pending = await startPhoneHandshake({
    pairing,
    identity: phoneIdentity,
    phoneDeviceId: phoneIdentity.deviceId,
    now: 1_700_000_000_000,
  });
  await session.handleRelayFrame(JSON.stringify(pending.clientHello));
  await session.settle();
  const completed = await finishPhoneHandshake(
    pending,
    JSON.parse(toPhone[toPhone.length - 1]),
    phoneIdentity,
    1_700_000_000_000,
  );
  const channel = createPhoneChannel(completed);
  await session.handleRelayFrame(JSON.stringify(completed.clientAuth));
  await session.settle();
  await session.handleRelayFrame(JSON.stringify(buildResumeState(completed, 0)));
  await session.settle();

  /**
   * Decrypted methods of every frame so far. Each frame is opened once: an
   * envelope is bound to its nonce, so a second decrypt fails.
   */
  const methods: string[] = [];
  let cursor = 0;
  async function phoneMethods(): Promise<string[]> {
    for (; cursor < toPhone.length; cursor += 1) {
      const envelope = JSON.parse(toPhone[cursor]);
      try {
        const payload = JSON.parse((await channel.decryptEnvelope(envelope)).payloadText);
        if (payload.method) methods.push(String(payload.method));
      } catch {
        // Not an encrypted envelope yet (handshake frames).
      }
    }
    return methods;
  }

  // Follow one thread, then drive that thread and an unrelated one.
  followList.add("t-1");
  codexHandler.current?.(JSON.stringify(notification("turn/started", { threadId: "t-1", turn: { id: "turn-1" } })));
  await session.settle();
  const followed = await phoneMethods();
  expect(followed.filter((method) => method === ACTIVITY_UPDATED_METHOD).length).toBe(1);
  expect(followed.includes("turn/started")).toBe(true);

  codexHandler.current?.(JSON.stringify(notification("turn/started", { threadId: "t-2", turn: { id: "turn-2" } })));
  await session.settle();
  const after = await phoneMethods();
  // The unrelated thread travels as a notification but never as activity.
  expect(after.filter((method) => method === ACTIVITY_UPDATED_METHOD).length).toBe(1);
  expect(after.filter((method) => method === "turn/started").length).toBe(2);

  // The projector already knows both threads, subscribed or not.
  expect(session.activity().get("t-2")?.runtime).toBe("active");

  // A reconnect replays everything the phone follows.
  session.resyncActivity();
  await session.settle();
  const resynced = await phoneMethods();
  expect(resynced.filter((method) => method === ACTIVITY_UPDATED_METHOD).length).toBe(2);
  session.stop();
});
