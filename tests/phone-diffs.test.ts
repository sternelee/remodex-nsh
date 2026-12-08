import { expect, test } from "nsh/test";
import {
  canRenderPatch,
  parsePatchFiles,
  patchFileByPath,
  patchSummaryLine,
  patchTotals,
} from "../src/ui/phone-diffs";

const TWO_FILES = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 111..222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,3 +1,4 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
  "diff --git a/docs/readme.md b/docs/readme.md",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/docs/readme.md",
  "@@ -0,0 +1,2 @@",
  "+# Title",
  "+Body",
].join("\n");

test("an aggregate patch splits into one entry per file", () => {
  const files = parsePatchFiles(TWO_FILES);
  expect(files.length).toBe(2);
  expect(files[0]?.path).toBe("src/a.ts");
  expect(files[0]?.status).toBe("modified");
  expect(files[0]?.additions).toBe(2);
  expect(files[0]?.deletions).toBe(1);
  expect(files[1]?.path).toBe("docs/readme.md");
  expect(files[1]?.status).toBe("added");
  expect(files[1]?.additions).toBe(2);
  expect(files[1]?.deletions).toBe(0);
});

test("each file keeps its own slice, headers included", () => {
  const [first, second] = parsePatchFiles(TWO_FILES);
  expect(first!.body.startsWith("diff --git a/src/a.ts b/src/a.ts")).toBe(true);
  expect(first!.body.includes("docs/readme.md")).toBe(false);
  expect(second!.body.startsWith("diff --git a/docs/readme.md")).toBe(true);
  expect(second!.body.includes("const c = 4;")).toBe(false);
});

test("header lines are not counted as changes", () => {
  const [file] = parsePatchFiles(TWO_FILES);
  expect(file!.additions).toBe(2);
  expect(file!.deletions).toBe(1);
});

test("a rename keeps both paths", () => {
  const patch = [
    "diff --git a/old/name.ts b/new/name.ts",
    "similarity index 95%",
    "rename from old/name.ts",
    "rename to new/name.ts",
    "@@ -1 +1 @@",
    "-const x = 1;",
    "+const x = 2;",
  ].join("\n");
  const [file] = parsePatchFiles(patch);
  expect(file!.status).toBe("renamed");
  expect(file!.path).toBe("new/name.ts");
  expect(file!.previousPath).toBe("old/name.ts");
  expect(patchFileByPath([file!], "old/name.ts")?.path).toBe("new/name.ts");
});

test("a deletion is recognised and counts the removed lines", () => {
  const patch = [
    "diff --git a/gone.ts b/gone.ts",
    "deleted file mode 100644",
    "--- a/gone.ts",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-one",
    "-two",
  ].join("\n");
  const [file] = parsePatchFiles(patch);
  expect(file!.status).toBe("deleted");
  expect(file!.path).toBe("gone.ts");
  expect(file!.deletions).toBe(2);
});

test("binary files are marked and not counted as lines", () => {
  const patch = [
    "diff --git a/logo.png b/logo.png",
    "index 111..222 100644",
    "Binary files a/logo.png and b/logo.png differ",
  ].join("\n");
  const [file] = parsePatchFiles(patch);
  expect(file!.binary).toBe(true);
  expect(file!.additions).toBe(0);
});

test("a bare unified diff still counts as one file", () => {
  const patch = ["--- a/only.ts", "+++ b/only.ts", "@@ -1 +1 @@", "-a", "+b"].join("\n");
  const files = parsePatchFiles(patch);
  expect(files.length).toBe(1);
  expect(files[0]?.path).toBe("only.ts");
});

test("totals and the summary line read as one sentence", () => {
  const files = parsePatchFiles(TWO_FILES);
  const totals = patchTotals(files);
  expect(totals).toEqual({ files: 2, additions: 4, deletions: 1 });
  expect(patchSummaryLine(files)).toBe("2 files · +4 −1");
  expect(patchSummaryLine([files[0]!])).toBe("src/a.ts · +2 −1");
  expect(patchSummaryLine([])).toBe("No changes");
});

test("an empty or noisy patch yields nothing to show", () => {
  expect(parsePatchFiles("")).toEqual([]);
  expect(parsePatchFiles("   \n  ")).toEqual([]);
  expect(parsePatchFiles("just some prose\nwith lines")).toEqual([]);
});

test("a body is only laid out when it is small enough", () => {
  expect(canRenderPatch("@@ -1 +1 @@\n-a\n+b")).toBe(true);
  const longLine = "+".concat("x".repeat(20_000));
  expect(canRenderPatch(longLine)).toBe(false);
  const manyLines = Array.from({ length: 2_100 }, () => " context").join("\n");
  expect(canRenderPatch(manyLines)).toBe(false);
});
