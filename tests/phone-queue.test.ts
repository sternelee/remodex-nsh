import { expect, test } from "nsh/test";
import { queuedHint, queuedLabel, queuedRows, withoutQueuedPrompt } from "../src/ui/phone-queue";

test("each queued prompt becomes a row with a readable preview", () => {
  const rows = queuedRows(["Fix the test\nand the code", "  Ship it  "]);
  expect(rows.length).toBe(2);
  expect(rows[0]?.index).toBe(0);
  expect(rows[0]?.preview).toBe("Fix the test");
  expect(rows[0]?.text).toBe("Fix the test\nand the code");
  expect(rows[1]?.preview).toBe("Ship it");
});

test("a long first line is clipped instead of pushing the panel wide", () => {
  const preview = queuedRows([`${"word ".repeat(40)}`])[0]!.preview;
  expect(preview.length).toBe(80);
  expect(preview.endsWith("…")).toBe(true);
});

test("the label and hint only speak when something is waiting", () => {
  expect(queuedLabel([])).toBe(null);
  expect(queuedLabel(["a"])).toBe("Queued · 1");
  expect(queuedLabel(["a", "b"])).toBe("Queued · 2");
  expect(queuedHint([])).toBe(null);
  expect(queuedHint(["a"])).toBe("Sends when the running turn finishes.");
  expect(queuedHint(["a", "b", "c"]!)).toBe("3 follow-ups send in order as each turn finishes.");
});

test("removing an item keeps the order and reports an impossible index", () => {
  expect(withoutQueuedPrompt(["a", "b", "c"], 1)).toEqual(["a", "c"]);
  expect(withoutQueuedPrompt(["a"], 0)).toEqual([]);
  expect(withoutQueuedPrompt(["a"], 3)).toBe(null);
  expect(withoutQueuedPrompt(["a"], -1)).toBe(null);
  expect(withoutQueuedPrompt(["a"], 0.5)).toBe(null);
});

test("the panel label and hint survive a queue that shrinks", () => {
  const list = ["first", "second"];
  const afterEdit = withoutQueuedPrompt(list, 0)!;
  expect(queuedLabel(afterEdit)).toBe("Queued · 1");
  expect(queuedHint(afterEdit)).toBe("Sends when the running turn finishes.");
  expect(queuedLabel(withoutQueuedPrompt(afterEdit, 0)!)).toBe(null);
  expect(queuedHint(withoutQueuedPrompt(afterEdit, 0)!)).toBe(null);
});
