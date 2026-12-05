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
