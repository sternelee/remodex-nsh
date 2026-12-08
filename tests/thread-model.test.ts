import { expect, test } from "nsh/test";
import {
  createThreadModel,
  messageKindForItemType,
  messagePreview,
  readPlanSteps,
} from "../src/client/thread-model";

const SNAPSHOT = {
  thread: { id: "t1", title: "Fix the bridge", cwd: "/repo", updatedAt: 20 },
  turns: [
    {
      id: "turn1",
      items: [
        { id: "i1", type: "userMessage", role: "user", text: "Make reconnect deterministic.", createdAt: 1 },
        { id: "i2", type: "reasoning", text: "Look at the timer." },
        { id: "i3", type: "commandExecution", command: "bun test", exitCode: 0, text: "ok" },
      ],
    },
  ],
};

test("thread reads become ordered typed messages", () => {
  const model = createThreadModel("t1", () => 100);
  model.applyThreadRead(SNAPSHOT as unknown as never);
  const messages = model.messages();
  expect(messages.length).toBe(3);
  expect(messages[0]!.kind).toBe("chat");
  expect(messages[0]!.role).toBe("user");
  expect(messages[1]!.kind).toBe("thinking");
  expect(messages[2]!.kind).toBe("commandExecution");
  expect(messages[2]!.command).toBe("bun test");
  expect(model.thread()!.title).toBe("Fix the bridge");
  expect(messagePreview(messages)).toBe("ok");
});

test("streaming updates keep insertion order and clear on completion", () => {
  const model = createThreadModel("t1", () => 5);
  model.applyThreadRead(SNAPSHOT as unknown as never);
  model.applyNotification("item/updated", { threadId: "t1", turnId: "turn1", item: { id: "i2", type: "reasoning", text: "Look at the timer again." } });
  expect(model.isStreaming()).toBe(true);
  const before = model.messages().map((message) => message.id);
  model.applyNotification("item/completed", {
    threadId: "t1",
    turnId: "turn1",
    item: { id: "i4", type: "agentMessage", text: "Added settle()." },
  });
  const after = model.messages();
  expect(after.length).toBe(4);
  expect(after.map((message) => message.id).slice(0, 3)).toEqual(before);
  expect(model.messages().find((message) => message.id === "i2")!.text).toBe("Look at the timer again.");
  expect(model.isStreaming()).toBe(true);
  model.applyNotification("turn/completed", { threadId: "t1", turn: { id: "turn1" } });
  expect(model.isStreaming()).toBe(false);
});

test("plan steps and pending prompts are surfaced", () => {
  const model = createThreadModel("t1");
  model.applyThreadRead({ thread: { id: "t1" }, turns: [] } as unknown as never);
  model.applyNotification("turn/plan/updated", {
    threadId: "t1",
    turnId: "turn9",
    plan: [{ step: "Read the test", status: "completed" }, { step: "Replace the timer", status: "in_progress" }],
  });
  expect(model.planSteps().length).toBe(2);
  expect(model.planSteps()[1]!.status).toBe("in_progress");
  expect(model.applyNotification("item/tool/requestUserInput", { threadId: "t1", turnId: "turn9", question: "Proceed?" })).toBe(true);
  expect(model.pendingPrompt()!.text).toBe("Proceed?");
});

test("search filters messages and kinds map to the client vocabulary", () => {
  const model = createThreadModel("t1");
  model.applyThreadRead(SNAPSHOT as unknown as never);
  expect(model.search("RECONNECT").length).toBe(1);
  expect(model.search("nothing").length).toBe(0);
  expect(messageKindForItemType("mcpToolCall")).toBe("toolActivity");
  expect(messageKindForItemType("subagentAction")).toBe("subagentAction");
  expect(messageKindForItemType("unknownType")).toBe(null);
  expect(readPlanSteps({ steps: ["a", { text: "b", status: "completed" }] }).map((step) => step.step)).toEqual(["a", "b"]);
});

test("replayed notifications do not duplicate items", () => {
  const model = createThreadModel("t1");
  model.applyThreadRead(SNAPSHOT as unknown as never);
  const update = { threadId: "t1", turnId: "turn1", item: { id: "i3", type: "commandExecution", command: "bun test", exitCode: 0, text: "ok again" } };
  model.applyNotification("item/updated", update);
  model.applyNotification("item/updated", update);
  expect(model.messages().length).toBe(3);
  expect(model.messages()[2]!.text).toBe("ok again");
});

test("token usage and turn diffs are tracked per thread", () => {
  const model = createThreadModel("t1");
  expect(model.usage()).toBe(null);
  model.applyNotification("thread/tokenUsage/updated", {
    threadId: "t1",
    usage: { tokensUsed: 1200, tokenLimit: 200000 },
  });
  expect(model.usage()!.tokensUsed).toBe(1200);
  expect(model.usage()!.tokenLimit).toBe(200000);

  model.applyNotification("turn/diff/updated", { threadId: "t1", turnId: "turn_1", diff: "--- a\n+++ b\n" });
  model.applyNotification("turn/diff/updated", { threadId: "t1", turnId: "turn_1", diff: "--- a\n+++ b\n+line\n" });
  expect(model.diffs().length).toBe(1);
  expect(model.diffs()[0]!.diff).toContain("+line");
});

test("streamed deltas append to one row per item instead of stacking rows", () => {
  const model = createThreadModel("t1", () => 100);
  model.applyThreadRead({ thread: { id: "t1" }, turns: [] } as unknown as never);

  model.applyNotification("item/agentMessage/delta", { turnId: "turn1", itemId: "a1", delta: "Refactor " });
  model.applyNotification("item/agentMessage/delta", { turnId: "turn1", itemId: "a1", delta: "the bridge." });
  // A reasoning summary part starts a new paragraph inside the same row.
  model.applyNotification("item/reasoning/summaryTextDelta", { turnId: "turn1", itemId: "r1", delta: "First trace." });
  model.applyNotification("item/reasoning/summaryPartAdded", { turnId: "turn1", itemId: "r1", delta: "Second trace." });
  // Command output is buffered on the row's detail, not its text.
  model.applyNotification("item/commandExecution/outputDelta", { turnId: "turn1", itemId: "c1", delta: "line 1\n" });
  model.applyNotification("item/commandExecution/outputDelta", { turnId: "turn1", itemId: "c1", delta: "line 2\n" });

  const messages = model.messages();
  expect(messages.length).toBe(3);
  const chat = messages.find((message) => message.id === "a1")!;
  expect(chat.text).toBe("Refactor the bridge.");
  expect(chat.isStreaming).toBe(true);
  const thinking = messages.find((message) => message.id === "r1")!;
  expect(thinking.text).toBe("First trace.\n\nSecond trace.");
  const command = messages.find((message) => message.id === "c1")!;
  expect(command.text).toBe("");
  expect(command.detail).toBe("line 1\nline 2\n");

  // The canonical snapshot replaces the streamed text without removing the row.
  model.applyNotification("item/completed", {
    turnId: "turn1",
    item: { id: "a1", type: "agentMessage", text: "Refactor the bridge and settle it." },
  });
  const completed = model.messages().find((message) => message.id === "a1")!;
  expect(completed.text).toBe("Refactor the bridge and settle it.");
  expect(completed.isStreaming).toBe(false);
});

test("deltas without text are ignored", () => {
  const model = createThreadModel("t1", () => 100);
  expect(model.applyNotification("item/agentMessage/delta", { turnId: "turn1", itemId: "a1" })).toBe(false);
  expect(model.messages().length).toBe(0);
});

test("thread status keeps a desktop-started run visible without turn/started", () => {
  const model = createThreadModel("t1", () => 100);
  model.applyThreadRead({ thread: { id: "t1" }, turns: [] } as unknown as never);
  expect(model.isRunning()).toBe(false);

  // The Mac starts the run itself; this phone only sees the status broadcast.
  expect(model.applyNotification("thread/status/changed", { threadId: "t1", status: { type: "active" } })).toBe(true);
  expect(model.isRunning()).toBe(true);

  // A replayed "running" event describes a past moment, so it must not revive a
  // run the phone is not streaming (the original checks the replay marker).
  const idle = createThreadModel("t2", () => 100);
  idle.applyNotification("thread/status/changed", {
    threadId: "t2",
    status: { type: "active" },
    remodexReplayedEvent: true,
  });
  expect(idle.isRunning()).toBe(false);

  model.applyNotification("turn/completed", { threadId: "t1", turnId: "turn1" });
  expect(model.isRunning()).toBe(false);
});

test("status spellings normalize the way the original client does", () => {
  const model = createThreadModel("t1", () => 100);
  model.applyNotification("thread/status/changed", { threadId: "t1", status: "in_progress" });
  expect(model.isRunning()).toBe(true);
  model.applyNotification("thread/status/changed", { threadId: "t1", event: { status: { statusType: "Not-Loaded" } } });
  expect(model.isRunning()).toBe(false);
});

test("thread/replaced asks the screen to re-read a re-keyed thread once", () => {
  const model = createThreadModel("t1");
  expect(model.takeReplaced()).toBe(false);
  expect(model.applyNotification("thread/replaced", { threadId: "t1" })).toBe(true);
  expect(model.takeReplaced()).toBe(true);
  // A second read must not fire again from the same notification.
  expect(model.takeReplaced()).toBe(false);
});

test("auto approval reviews become their own settled row", () => {
  const model = createThreadModel("t1", () => 500);
  const params = (status: string, extra: Record<string, unknown> = {}) => ({
    threadId: "t1",
    reviewId: "rev1",
    turnId: "turn1",
    review: { status, riskLevel: "high", rationale: "deletes data" },
    action: { type: "command", source: "shell", command: "rm -rf build", cwd: "/repo" },
    startedAtMs: 400,
    ...extra,
  });

  // A live review streams until it settles.
  expect(model.applyNotification("item/autoApprovalReview", params("inProgress") as never)).toBe(true);
  expect(model.messages().length).toBe(1);
  expect(model.messages()[0]?.review?.status).toBe("inProgress");
  expect(model.messages()[0]?.isStreaming).toBe(true);
  expect(model.messages()[0]?.text).toBe("rm -rf build");

  expect(model.applyNotification("item/autoApprovalReview", params("denied", { completedAtMs: 460 }) as never)).toBe(true);
  expect(model.messages().length).toBe(1);
  expect(model.messages()[0]?.isStreaming).toBe(false);
  expect(model.guardianReview("rev1")?.retryApproved).toBe(false);

  // A late non-terminal replay must not reopen the settled decision.
  expect(model.applyNotification("item/autoApprovalReview", params("inProgress") as never)).toBe(false);
  expect(model.messages()[0]?.review?.status).toBe("denied");

  // Approving the retry settles the row and keeps it that way.
  expect(model.markGuardianRetryApproved("rev1")).toBe(true);
  expect(model.guardianReview("rev1")?.retryApproved).toBe(true);
  expect(model.markGuardianRetryApproved("missing")).toBe(false);

  // A review for another thread is not this model's business.
  expect(model.applyNotification("item/autoApprovalReview", params("approved", { threadId: "t2" }) as never)).toBe(false);
});

test("the review lifecycle methods and the terminal-interaction update land on one row", () => {
  const model = createThreadModel("thread_review");
  model.applySnapshot([], null);
  const params = {
    threadId: "thread_review",
    reviewId: "rev-1",
    turnId: "turn-1",
    status: "inProgress",
    review: { status: "inProgress" },
    action: { type: "exec", command: ["rm", "-rf", "build"] },
  };
  expect(model.applyNotification("item/autoApprovalReview/started", params)).toBe(true);
  expect(model.applyNotification("item/autoApprovalReview/completed", {
    ...params,
    status: "denied",
    review: { status: "denied" },
  })).toBe(true);
  const rows = model.messages().filter((message) => message.kind === "autoApprovalReview");
  expect(rows.length).toBe(1);
  expect(rows[0]?.review?.status).toBe("denied");
  expect(rows[0]?.isStreaming).toBe(false);

  // A late `started` cannot reopen the denied review.
  model.applyNotification("item/autoApprovalReview/started", params);
  expect(model.messages().filter((message) => message.kind === "autoApprovalReview")[0]?.review?.status).toBe("denied");

  // `item/commandExecution/terminalInteraction` carries the run's status the way
  // the runtime writes it: a phase plus the command it belongs to.
  model.applyNotification("item/started", {
    threadId: "thread_review",
    turnId: "turn-1",
    item: { id: "item-cmd", type: "commandExecution", command: "npm test", status: "inProgress" },
  });
  const applied = model.applyNotification("item/commandExecution/terminalInteraction", {
    threadId: "thread_review",
    turnId: "turn-1",
    itemId: "item-cmd",
    interaction: { kind: "stdin", text: "y" },
  });
  expect(applied).toBe(true);
  const row = model.messages().find((message) => message.itemId === "item-cmd");
  expect(row?.kind).toBe("commandExecution");
  expect(row?.text).toContain("npm test");
});

test("older turns are prepended without disturbing the rows already on screen", () => {
  const model = createThreadModel("t1", () => 100);
  model.applyThreadRead({
    thread: { id: "t1", title: "Long task", cwd: "/repo" },
    turns: [
      {
        id: "turn2",
        items: [
          { id: "i3", type: "userMessage", role: "user", text: "and now?" },
          { id: "i4", type: "agentMessage", text: "working on it" },
        ],
      },
    ],
  } as unknown as never);
  expect(model.messages().map((message) => message.text)).toEqual(["and now?", "working on it"]);

  const added = model.prependHistoryTurns([
    {
      id: "turn1",
      items: [
        { id: "i1", type: "userMessage", role: "user", text: "start here" },
        { id: "i2", type: "agentMessage", text: "done" },
      ],
    },
  ] as unknown as never);
  expect(added).toBe(2);
  expect(model.messages().map((message) => message.text)).toEqual([
    "start here",
    "done",
    "and now?",
    "working on it",
  ]);

  // Re-paging the same page adds nothing and keeps the order.
  expect(model.prependHistoryTurns([{ id: "turn1", items: [{ id: "i1", type: "userMessage", text: "start here" }] }] as unknown as never))
    .toBe(0);
});
