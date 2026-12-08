// The timeline projection is the difference between what the runtime streams and
// what a reader can follow. Each test pins one pass of the original reducer.

import { expect, test } from "nsh/test";
import type { ThreadMessage } from "../src/client/thread-model";
import {
  assistantResponseMessageId,
  collapseThinkingMessages,
  enforceIntraTurnOrder,
  mergeThinkingText,
  projectTimeline,
  removeDuplicateAssistantMessages,
  removeDuplicateFileChanges,
  removeDuplicateReasoningSummaries,
  removeDuplicateUserMessages,
  removeHiddenSystemMarkers,
  removeThinkingCommandEchoes,
  userTextsMatch,
  MANUAL_PUSH_ITEM_ID,
} from "../src/client/timeline";

let counter = 0;

function row(partial: Partial<ThreadMessage> & Pick<ThreadMessage, "role" | "kind" | "text">): ThreadMessage {
  counter += 1;
  return {
    id: partial.id ?? `row-${counter}`,
    threadId: partial.threadId ?? "thread-1",
    role: partial.role,
    kind: partial.kind,
    text: partial.text,
    createdAt: partial.createdAt ?? 1_700_000_000_000,
    turnId: "turnId" in partial ? (partial.turnId ?? null) : "turn-1",
    itemId: partial.itemId ?? null,
    isStreaming: partial.isStreaming ?? false,
    orderIndex: partial.orderIndex ?? counter,
  };
}

test("the manual push marker never reaches the screen", () => {
  const messages = [
    row({ role: "user", kind: "chat", text: "ship it" }),
    row({ role: "system", kind: "chat", text: "pushed", itemId: MANUAL_PUSH_ITEM_ID }),
  ];
  const kept = removeHiddenSystemMarkers(messages);
  expect(kept.length).toBe(1);
  expect(kept[0]?.text).toBe("ship it");
});

test("a late file-change card returns to the turn that owns it", () => {
  const messages = [
    row({ role: "user", kind: "chat", text: "add a button", turnId: "turn-1" }),
    row({ role: "assistant", kind: "chat", text: "Added it.", turnId: "turn-1", itemId: "a1" }),
    row({ role: "user", kind: "chat", text: "now the label", turnId: "turn-2" }),
    row({ role: "system", kind: "fileChange", text: "src/button.ts", turnId: "turn-1" }),
  ];
  const projected = projectTimeline(messages);
  const order = projected.map((message) => `${message.turnId}:${message.kind}`);
  expect(order).toEqual([
    "turn-1:chat",
    "turn-1:chat",
    "turn-1:fileChange",
    "turn-2:chat",
  ]);
});

test("a card is only pulled back when a confirmed newer turn sits in between", () => {
  // TurnTimelineReducer.swift:288 counts only non-empty, *different* turn ids. A
  // nil-turn row may be an in-flight steer of the same running turn, so it never
  // triggers relocation and the card stays where the runtime put it.
  const messages = [
    row({ role: "user", kind: "chat", text: "start", turnId: "turn-1" }),
    row({ role: "assistant", kind: "chat", text: "working", turnId: "turn-1", itemId: "a1" }),
    row({ role: "user", kind: "chat", text: "also this", turnId: null }),
    row({ role: "system", kind: "fileChange", text: "src/a.ts", turnId: "turn-1" }),
  ];
  const projected = projectTimeline(messages);
  expect(projected.map((message) => `${message.turnId ?? "none"}:${message.kind}`)).toEqual([
    "turn-1:chat",
    "turn-1:chat",
    "none:chat",
    "turn-1:fileChange",
  ]);
});

test("a single-item turn that arrived out of order is repaired by role", () => {
  const messages = [
    row({ role: "system", kind: "thinking", text: "weighing options", turnId: "turn-1", itemId: "t1", orderIndex: 1 }),
    row({ role: "system", kind: "fileChange", text: "src/a.ts", turnId: "turn-1", orderIndex: 2 }),
    row({ role: "user", kind: "chat", text: "do the thing", turnId: "turn-1", orderIndex: 3 }),
  ];
  const ordered = enforceIntraTurnOrder(messages);
  expect(ordered.map((message) => `${message.role}:${message.kind}`)).toEqual([
    "user:chat",
    "system:thinking",
    "system:fileChange",
  ]);
});

test("a turn with activity on both sides keeps the order it streamed in", () => {
  const messages = [
    row({ role: "user", kind: "chat", text: "do the thing", turnId: "turn-1", orderIndex: 1 }),
    row({ role: "system", kind: "commandExecution", text: "running npm test", turnId: "turn-1", orderIndex: 2 }),
    row({ role: "assistant", kind: "chat", text: "The build is red.", turnId: "turn-1", itemId: "a1", orderIndex: 3 }),
    row({ role: "system", kind: "commandExecution", text: "running npm build", turnId: "turn-1", orderIndex: 4 }),
    row({ role: "system", kind: "fileChange", text: "src/a.ts", turnId: "turn-1", orderIndex: 5 }),
  ];
  const ordered = enforceIntraTurnOrder(messages);
  expect(ordered.map((message) => message.text)).toEqual([
    "do the thing",
    "running npm test",
    "The build is red.",
    "running npm build",
    "src/a.ts",
  ]);
});

test("a steer prompt keeps its place instead of jumping to the turn opener", () => {
  const messages = [
    row({ role: "user", kind: "chat", text: "start", turnId: "turn-1", orderIndex: 1 }),
    row({ role: "assistant", kind: "chat", text: "partial", turnId: "turn-1", itemId: "a1", orderIndex: 2 }),
    row({ role: "user", kind: "chat", text: "actually change it", turnId: "turn-1", orderIndex: 3 }),
    row({ role: "assistant", kind: "chat", text: "changed", turnId: "turn-1", itemId: "a2", orderIndex: 4 }),
  ];
  const ordered = enforceIntraTurnOrder(messages);
  expect(ordered.map((message) => message.text)).toEqual([
    "start",
    "partial",
    "actually change it",
    "changed",
  ]);
});

test("thinking snapshots fold into the row that is already there", () => {
  const messages = [
    row({ role: "system", kind: "thinking", text: "Looking at the", itemId: "t1" }),
    row({ role: "system", kind: "thinking", text: "Looking at the tests and the bridge", itemId: "t1" }),
    row({ role: "system", kind: "thinking", text: "Looking at the tests and the bridge code", itemId: "t1" }),
  ];
  const collapsed = collapseThinkingMessages(messages);
  expect(collapsed.length).toBe(1);
  expect(collapsed[0]?.text).toBe("Looking at the tests and the bridge code");
});

test("a new thinking row after the answer is not folded into the old one", () => {
  const messages = [
    row({ role: "system", kind: "thinking", text: "first thought", itemId: "t1" }),
    row({ role: "assistant", kind: "chat", text: "answer one", itemId: "a1" }),
    row({ role: "system", kind: "thinking", text: "second thought", itemId: "t2" }),
  ];
  const collapsed = collapseThinkingMessages(messages);
  expect(collapsed.length).toBe(3);
});

test("the placeholder never wins over real reasoning", () => {
  expect(mergeThinkingText("Thinking...", "real reasoning")).toBe("real reasoning");
  expect(mergeThinkingText("real reasoning", "Thinking...")).toBe("real reasoning");
  expect(mergeThinkingText("first", "second")).toBe("first\nsecond");
});

test("a thinking row that only echoes a command card is dropped", () => {
  const messages = [
    row({ role: "system", kind: "commandExecution", text: "running npm test", turnId: "turn-1" }),
    row({ role: "system", kind: "thinking", text: "running npm test", turnId: "turn-1", itemId: "t1" }),
    row({ role: "system", kind: "thinking", text: "checking why the test fails", turnId: "turn-1", itemId: "t2" }),
  ];
  const kept = removeThinkingCommandEchoes(messages);
  expect(kept.length).toBe(2);
  expect(kept[1]?.text).toBe("checking why the test fails");
});

test("a reasoning summary section is shown once per turn", () => {
  const summary = "**Planning the change**\n\n<!-- -->";
  const messages = [
    row({ role: "system", kind: "thinking", text: summary, turnId: "turn-1", itemId: "t1" }),
    row({ role: "system", kind: "thinking", text: summary, turnId: "turn-1", itemId: "t2" }),
    row({
      role: "system",
      kind: "thinking",
      text: `**Planning the change**\n\n**Writing the code**\n\n<!-- -->`,
      turnId: "turn-1",
      itemId: "t3",
    }),
  ];
  const kept = removeDuplicateReasoningSummaries(messages);
  expect(kept.length).toBe(2);
  expect(kept[1]?.text).toBe("**Writing the code**\n\n<!-- -->");
});

test("the same prompt typed twice folds into one row", () => {
  const messages = [
    row({ role: "user", kind: "chat", text: "fix the build" }),
    row({ role: "user", kind: "chat", text: "fix the build  " }),
  ];
  const kept = removeDuplicateUserMessages(messages);
  expect(kept.length).toBe(1);
});

test("an optimistic row gains the turn id of its echo", () => {
  const messages = [
    row({ role: "user", kind: "chat", text: "fix the build", turnId: null, createdAt: 1_700_000_000_000 }),
    row({ role: "user", kind: "chat", text: "fix the build", turnId: "turn-9", createdAt: 1_700_000_000_004 }),
  ];
  const kept = removeDuplicateUserMessages(messages);
  expect(kept.length).toBe(1);
  expect(kept[0]?.turnId).toBe("turn-9");
});

test("two different prompts a minute apart stay separate rows", () => {
  const messages = [
    row({ role: "user", kind: "chat", text: "first ask", turnId: null, createdAt: 1_700_000_000_000 }),
    row({ role: "user", kind: "chat", text: "first ask", turnId: null, createdAt: 1_700_000_060_000 }),
  ];
  const kept = removeDuplicateUserMessages(messages);
  expect(kept.length).toBe(2);
});

test("the same skill written two ways compares equal, a different one does not", () => {
  // Mirrors CodexService+History.swift: the key is the body plus the mention set,
  // so `$x` and `/x` collapse while `$a` and `$b` never do.
  expect(userTextsMatch("$security-review check this", "/security-review check this")).toBe(true);
  expect(userTextsMatch("$alpha do it", "$beta do it")).toBe(false);
  // A body without any mention token carries no mention set, so the expanded
  // display name ("Security Review") is a *different* key, not the same prompt.
  expect(userTextsMatch("$security-review check this", "Security Review check this")).toBe(false);
  expect(userTextsMatch("plain words", "plain words")).toBe(true);
});

test("a grown file-change card supersedes the smaller one", () => {
  const messages = [
    row({ role: "system", kind: "fileChange", text: "src/a.ts", turnId: "turn-1", isStreaming: true }),
    row({ role: "system", kind: "fileChange", text: "src/a.ts\nsrc/b.ts", turnId: "turn-1" }),
  ];
  const kept = removeDuplicateFileChanges(messages);
  expect(kept.length).toBe(1);
  expect(kept[0]?.text).toContain("src/b.ts");
});

test("cards from different turns both stay", () => {
  const messages = [
    row({ role: "system", kind: "fileChange", text: "src/a.ts", turnId: "turn-1" }),
    row({ role: "system", kind: "fileChange", text: "src/a.ts", turnId: "turn-2" }),
  ];
  const kept = removeDuplicateFileChanges(messages);
  expect(kept.length).toBe(2);
});

test("a replayed assistant row is not shown twice", () => {
  const messages = [
    row({ role: "assistant", kind: "chat", text: "All tests pass.", turnId: "turn-1", itemId: "a1" }),
    row({ role: "assistant", kind: "chat", text: "All tests pass.", turnId: "turn-1", itemId: "a1" }),
  ];
  const kept = removeDuplicateAssistantMessages(messages);
  expect(kept.length).toBe(1);
});

test("the projection keeps a real conversation intact", () => {
  const messages = [
    row({ role: "user", kind: "chat", text: "why is the build red?", turnId: "turn-1" }),
    row({ role: "system", kind: "thinking", text: "Reading the log", turnId: "turn-1", itemId: "t1" }),
    row({ role: "system", kind: "commandExecution", text: "running npm test", turnId: "turn-1" }),
    row({ role: "assistant", kind: "chat", text: "One assertion is stale.", turnId: "turn-1", itemId: "a1" }),
    row({ role: "system", kind: "fileChange", text: "tests/a.test.ts", turnId: "turn-1" }),
  ];
  const projected = projectTimeline(messages);
  expect(projected.map((message) => `${message.role}:${message.kind}`)).toEqual([
    "user:chat",
    "system:thinking",
    "system:commandExecution",
    "assistant:chat",
    "system:fileChange",
  ]);
});

test("the row to follow is the active turn's newest answer", () => {
  const messages = [
    row({ role: "assistant", kind: "chat", text: "old", turnId: "turn-1", itemId: "a1" }),
    row({ role: "assistant", kind: "chat", text: "new", turnId: "turn-2", itemId: "a2" }),
  ];
  expect(assistantResponseMessageId(messages, "turn-2")).toBe(messages[1]?.id ?? null);
  expect(assistantResponseMessageId(messages, "turn-3")).toBe(null);
});
