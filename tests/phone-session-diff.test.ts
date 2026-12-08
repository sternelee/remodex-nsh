import { expect, test } from "nsh/test";

import {
  MANUAL_PUSH_ITEM_ID,
  isPushResetText,
  sessionDiffLabel,
  sessionDiffTotals,
} from "../src/ui/phone-session-diff";

const patch = (file: string, additions: number, deletions: number): string =>
  [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,${deletions} +1,${additions} @@`,
    ...Array.from({ length: additions }, (_unused, index) => `+line ${index}`),
    ...Array.from({ length: deletions }, (_unused, index) => `-old ${index}`),
  ].join("\n");

const row = (overrides: Record<string, unknown>): never =>
  ({ id: "row", role: "system", kind: "fileChange", text: "", ...overrides }) as never;

test("a task without file changes has no badge", () => {
  expect(sessionDiffTotals([])).toBe(null);
  expect(
    sessionDiffTotals([row({ id: "chat", role: "assistant", text: patch("a.ts", 2, 1) })])
  ).toBe(null);
  expect(sessionDiffLabel(null)).toBe(null);
});

test("file-change rows add up across turns", () => {
  const totals = sessionDiffTotals([
    row({ id: "1", turnId: "t1", text: patch("src/a.ts", 3, 1) }),
    row({ id: "2", turnId: "t2", text: patch("src/b.ts", 2, 4) }),
  ]);
  expect(totals).toEqual({ additions: 5, deletions: 5, distinctDiffs: 2 });
  expect(sessionDiffLabel(totals)).toBe("+5 −5 · 2 changes");
});

test("a row that streamed and finalized counts once per turn", () => {
  const text = patch("src/a.ts", 3, 1);
  const totals = sessionDiffTotals([
    row({ id: "1", turnId: "t1", text }),
    row({ id: "2", turnId: "t1", text }),
  ]);
  expect(totals).toEqual({ additions: 3, deletions: 1, distinctDiffs: 1 });
  // The same edit in a second turn is a second change, not a duplicate.
  const twice = sessionDiffTotals([
    row({ id: "1", turnId: "t1", text }),
    row({ id: "2", turnId: "t2", text }),
  ]);
  expect(twice).toEqual({ additions: 6, deletions: 2, distinctDiffs: 2 });
});

test("a push resets the badge to what came after it", () => {
  expect(isPushResetText("Push completed on origin/main.")).toBe(true);
  expect(isPushResetText("  COMMIT & PUSH COMPLETED. ")).toBe(true);
  expect(isPushResetText("Pushed earlier")).toBe(false);

  const messages = [
    row({ id: "1", turnId: "t1", text: patch("src/a.ts", 3, 1) }),
    row({
      id: "marker",
      role: "system",
      kind: "chat",
      itemId: MANUAL_PUSH_ITEM_ID,
      text: "Push completed on origin/main.",
    }),
    row({ id: "2", turnId: "t2", text: patch("src/b.ts", 1, 2) }),
  ];
  expect(sessionDiffTotals(messages, "unpushed")).toEqual({
    additions: 1,
    deletions: 2,
    distinctDiffs: 1,
  });
  expect(sessionDiffTotals(messages, "thread")).toEqual({
    additions: 4,
    deletions: 3,
    distinctDiffs: 2,
  });
  // A push with nothing after it leaves nothing to badge.
  expect(sessionDiffTotals(messages.slice(0, 2), "unpushed")).toBe(null);
});

test("a legacy push message resets the badge without a marker id", () => {
  const totals = sessionDiffTotals([
    row({ id: "1", turnId: "t1", text: patch("src/a.ts", 3, 1) }),
    row({ id: "2", role: "system", kind: "chat", text: "commit & push completed." }),
  ]);
  expect(totals).toBe(null);
});

test("an oversized file-change body is skipped instead of parsed", () => {
  const big = `${patch("src/a.ts", 2, 1)}\n${"x".repeat(130_000)}`;
  expect(sessionDiffTotals([row({ id: "1", turnId: "t1", text: big })])).toBe(null);
});
