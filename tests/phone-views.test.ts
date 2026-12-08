// The phone screens draw each row with a renderer picked here, and they draw the
// rows the timeline projection produces rather than arrival order.

import { expect, test } from "nsh/test";
import type { ThreadMessage } from "../src/client/thread-model";
import {
  looksLikePatch,
  phoneMessageRows,
  phoneRowFormat,
} from "../src/ui/phone-views";

let counter = 0;

function row(
  partial: Partial<ThreadMessage> & Pick<ThreadMessage, "role" | "kind" | "text">,
): ThreadMessage {
  counter += 1;
  return {
    id: partial.id ?? `row-${counter}`,
    threadId: "thread-1",
    role: partial.role,
    kind: partial.kind,
    text: partial.text,
    createdAt: partial.createdAt ?? 1_700_000_000_000,
    turnId: partial.turnId === null ? null : (partial.turnId ?? "turn-1"),
    itemId: partial.itemId ?? null,
    isStreaming: partial.isStreaming ?? false,
    orderIndex: partial.orderIndex ?? counter,
  };
}

test("a reply is markdown, a prompt is plain, output is code", () => {
  expect(phoneRowFormat(row({ role: "assistant", kind: "chat", text: "**done**" }))).toBe("markdown");
  expect(phoneRowFormat(row({ role: "user", kind: "chat", text: "do it" }))).toBe("plain");
  expect(phoneRowFormat(row({ role: "system", kind: "thinking", text: "weighing" }))).toBe("plain");
  expect(phoneRowFormat(row({ role: "system", kind: "commandExecution", text: "npm test" }))).toBe("code");
  expect(phoneRowFormat(row({ role: "system", kind: "toolActivity", text: "read" }))).toBe("code");
});

test("an edited file shows a patch only when it carries one", () => {
  const patch = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new";
  expect(looksLikePatch(patch)).toBe(true);
  expect(phoneRowFormat(row({ role: "system", kind: "fileChange", text: patch }))).toBe("diff");
  expect(phoneRowFormat(row({ role: "system", kind: "fileChange", text: "src/a.ts" }))).toBe("code");
  expect(looksLikePatch("src/a.ts")).toBe(false);
});

test("rows are projected before they are drawn", () => {
  const rows = phoneMessageRows([
    row({ role: "user", kind: "chat", text: "add a button", turnId: "turn-1" }),
    row({ role: "assistant", kind: "chat", text: "Added it.", turnId: "turn-1", itemId: "a1" }),
    row({ role: "user", kind: "chat", text: "now the label", turnId: "turn-2" }),
    row({ role: "system", kind: "fileChange", text: "src/button.ts", turnId: "turn-1" }),
  ]);
  expect(rows.map((entry) => entry.label)).toEqual(["YOU", "CODEX", "FILE", "YOU"]);
});

test("a duplicated prompt is shown once, with the renderer of a prompt", () => {
  const rows = phoneMessageRows([
    row({ role: "user", kind: "chat", text: "fix the build", turnId: null, createdAt: 1_700_000_000_000 }),
    row({ role: "user", kind: "chat", text: "fix the build", turnId: "turn-9", createdAt: 1_700_000_000_004 }),
  ]);
  expect(rows.length).toBe(1);
  expect(rows[0]?.format).toBe("plain");
});

test("a command row keeps its output tail in the detail line", () => {
  const message = row({ role: "system", kind: "commandExecution", text: "running npm test" });
  message.command = "npm test";
  message.detail = "line one\nline two\nexit 1";
  message.exitCode = 1;
  const [entry] = phoneMessageRows([message]);
  expect(entry?.format).toBe("code");
  expect(entry?.failed).toBe(true);
  expect(entry?.detail).toContain("npm test");
  expect(entry?.detail).toContain("line two");
});

test("a proposed plan leaves the message body and lands on the row", () => {
  const rows = phoneMessageRows([
    {
      id: "m1",
      threadId: "t1",
      role: "assistant",
      kind: "chat",
      text: "Here is the shape of it:\n<proposed_plan>\n1. Read the bridge\n2. Rewrite the path\n</proposed_plan>",
      createdAt: 1,
      turnId: "turn_1",
      itemId: "item_1",
      isStreaming: false,
      orderIndex: 0,
    },
  ]);
  expect(rows[0]?.plan?.body).toBe("1. Read the bridge\n2. Rewrite the path");
  expect(rows[0]?.plan?.summary).toBe("Read the bridge");
  expect(rows[0]?.text).toBe("Here is the shape of it:");
  expect(rows[0]?.text.includes("<proposed_plan>")).toBe(false);
});

test("review findings leave the prose and become cards, worst first", () => {
  const rows = phoneMessageRows([
    {
      id: "m2",
      threadId: "t1",
      role: "assistant",
      kind: "chat",
      text: 'Two things.\n::code-comment{title="[P2] Slow" body="Quadratic." file="b.ts" start=2}\n::code-comment{title="[P1] Broken" body="It never closes." file="a.ts" start=7 end=9}',
      createdAt: 1,
      turnId: "turn_1",
      itemId: "item_2",
      isStreaming: false,
      orderIndex: 0,
    },
  ]);
  expect(rows[0]?.text).toBe("Two things.");
  expect(rows[0]?.findings.length).toBe(2);
  expect(rows[0]?.findings[0]?.title).toBe("Slow");
});

test("a memory citation never reaches the row", () => {
  const rows = phoneMessageRows([
    {
      id: "m3",
      threadId: "t1",
      role: "assistant",
      kind: "chat",
      text: "Done.\n<oai-mem-citation>\nmemory: prefers terse answers\n</oai-mem-citation>",
      createdAt: 1,
      turnId: "turn_1",
      itemId: "item_3",
      isStreaming: false,
      orderIndex: 0,
    },
  ]);
  expect(rows[0]?.text).toBe("Done.");
  expect(rows[0]?.text.includes("memory:")).toBe(false);
});

test("a streaming answer renders its open markers instead of flashing them", () => {
  const rows = phoneMessageRows([
    {
      id: "m4",
      threadId: "t1",
      role: "assistant",
      kind: "chat",
      text: "Start **bold",
      createdAt: 1,
      turnId: "turn_1",
      itemId: "item_4",
      isStreaming: true,
      orderIndex: 0,
    },
  ]);
  expect(rows[0]?.text).toBe("Start **bold**");
  expect(rows[0]?.streaming).toBe(true);
});
