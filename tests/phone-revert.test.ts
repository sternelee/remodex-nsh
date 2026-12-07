// Reading the bridge's revert answers, and picking the right diff to undo.

import { expect, test } from "nsh/test";
import {
  diffForTurn,
  readConflicts,
  revertBlockReason,
  revertFileList,
  revertPreviewFrom,
  revertResultFrom,
  revertSummary,
} from "../src/ui/phone-revert";

test("a preview reads every field and tolerates missing ones", () => {
  const preview = revertPreviewFrom({
    canRevert: true,
    affectedFiles: ["src/a.ts", " src/b.ts ", ""],
    conflicts: [],
    unsupportedReasons: [],
    stagedFiles: [],
  } as never);
  expect(preview.canRevert).toBe(true);
  expect(preview.affectedFiles).toEqual(["src/a.ts", "src/b.ts"]);
  expect(revertBlockReason(preview)).toBe("");
  expect(revertFileList(preview)).toBe("src/a.ts, src/b.ts");

  // An empty or malformed answer must not look revertable.
  const empty = revertPreviewFrom(null);
  expect(empty.canRevert).toBe(false);
  expect(empty.affectedFiles).toEqual([]);
  expect(revertFileList(empty)).toBe("No files");
  expect(revertPreviewFrom({ canRevert: "true" } as never).canRevert).toBe(false);
});

test("conflicts read from objects and from git's own text", () => {
  const conflicts = readConflicts([
    { path: "src/a.ts", message: "patch does not apply" },
    { path: "src/b.ts" },
    "src/c.ts: Hunk #1 FAILED at 4",
    "Patch does not apply.",
  ] as never);
  expect(conflicts.length).toBe(4);
  expect(conflicts[0]).toEqual({ path: "src/a.ts", message: "patch does not apply" });
  // A conflict without a message still names the file.
  expect(conflicts[1]).toEqual({ path: "src/b.ts", message: "Patch does not apply." });
  // "path: message" text is split.
  expect(conflicts[2]).toEqual({ path: "src/c.ts", message: "Hunk #1 FAILED at 4" });
  // Text without a path stays as the message.
  expect(conflicts[3]).toEqual({ path: "", message: "Patch does not apply." });
});

test("a blocked preview explains the first thing the user can fix", () => {
  const base = { canRevert: false, affectedFiles: ["a.ts"], conflicts: [], unsupportedReasons: [], stagedFiles: [] };
  expect(revertBlockReason({ ...base, stagedFiles: ["a.ts"] })).toBe("Staged changes in a.ts — unstage them first.");
  expect(revertBlockReason({ ...base, unsupportedReasons: ["Binary changes are not auto-revertable in v1."] })).toBe(
    "Binary changes are not auto-revertable in v1."
  );
  expect(revertBlockReason({ ...base, conflicts: [{ path: "a.ts", message: "patch does not apply" }] })).toBe(
    "a.ts: patch does not apply"
  );
  expect(revertBlockReason({ ...base, conflicts: [{ path: "", message: "nope" }] })).toBe("nope");
  expect(revertBlockReason({ ...base, conflicts: [{ path: "", message: "" }] })).toBe(
    "The patch does not apply any more."
  );
});

test("a result summarises success and failure", () => {
  const ok = revertResultFrom({ success: true, revertedFiles: ["a.ts", "b.ts"], conflicts: [] } as never);
  expect(revertSummary(ok)).toBe("Reverted 2 files: a.ts, b.ts.");
  expect(
    revertSummary(revertResultFrom({ success: true, revertedFiles: ["a.ts"] } as never))
  ).toBe("Reverted 1 file: a.ts.");
  expect(revertSummary(revertResultFrom({ success: true, revertedFiles: [] } as never))).toBe("Nothing to revert.");
  expect(
    revertSummary(revertResultFrom({ success: false, conflicts: [{ path: "a.ts", message: "gone" }] } as never))
  ).toBe("Revert failed — a.ts: gone");
  expect(revertSummary(revertResultFrom({ success: false } as never))).toBe("Revert failed.");
});

test("the newest diff for a turn wins, and a missing turn falls back to the last", () => {
  const diffs = [
    { turnId: "t1", diff: "first" },
    { turnId: "t1", diff: "second" },
    { turnId: "t2", diff: "other" },
  ];
  expect(diffForTurn(diffs, "t1")).toBe("second");
  expect(diffForTurn(diffs, "t2")).toBe("other");
  expect(diffForTurn(diffs, "t3")).toBe("");
  expect(diffForTurn(diffs, null)).toBe("other");
  expect(diffForTurn([], "t1")).toBe("");
});
