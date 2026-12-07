// Reading the bridge's file preview answer and fitting it into a phone card.

import { expect, test } from "nsh/test";
import {
  PREVIEW_MAX_CHARS,
  PREVIEW_MAX_LINES,
  filePreviewFrom,
  previewBody,
  previewFooter,
  previewHeader,
  previewMemo,
} from "../src/ui/phone-file-preview";

test("a file preview reads the bridge's answer and needs content", () => {
  const preview = filePreviewFrom(
    {
      path: "/repo/src/a.ts",
      fileName: "a.ts",
      byteLength: 2048,
      mtimeMs: 1_700_000_000_000,
      encoding: "utf-8",
      content: "line one\nline two",
      lineCount: 2,
    } as never,
    "/repo/src/a.ts"
  );
  expect(preview?.fileName).toBe("a.ts");
  expect(preview?.lineCount).toBe(2);
  expect(previewHeader(preview!)).toBe("a.ts · 2 lines · 2 KB");

  // A response without content and without notModified is not a preview.
  expect(filePreviewFrom({ path: "/repo/a.ts" } as never, "/repo/a.ts")).toBe(null);
  expect(filePreviewFrom(null, "/repo/a.ts")).toBe(null);

  // "Unchanged" is a valid answer, and it carries no body.
  const unchanged = filePreviewFrom(
    { path: "/repo/a.ts", notModified: true, byteLength: 12, mtimeMs: 5 } as never,
    "/repo/a.ts"
  );
  expect(unchanged?.notModified).toBe(true);
  expect(previewHeader(unchanged!)).toBe("a.ts · unchanged on the Mac");
  expect(previewBody(unchanged!).text).toBe("");
  expect(previewFooter(previewBody(unchanged!))).toBe("");

  // Missing metadata falls back to what the content proves.
  const sparse = filePreviewFrom({ path: "/repo/b.md", content: "one\ntwo\nthree" } as never, "/repo/b.md");
  expect(sparse?.fileName).toBe("b.md");
  expect(sparse?.lineCount).toBe(3);
  expect(sparse?.byteLength).toBe(0);
  expect(sparse?.encoding).toBe("utf-8");
});

test("a long file is cut by lines first, and one huge line is cut by characters", () => {
  const many = Array.from({ length: PREVIEW_MAX_LINES + 12 }, (_, index) => `line ${index + 1}`).join("\n");
  const preview = filePreviewFrom(
    { path: "/repo/big.txt", content: many, byteLength: many.length, lineCount: PREVIEW_MAX_LINES + 12 } as never,
    "/repo/big.txt"
  );
  const body = previewBody(preview!);
  expect(body.text.split("\n").length).toBe(PREVIEW_MAX_LINES);
  expect(body.truncatedLines).toBe(12);
  expect(body.truncatedChars).toBe(0);
  expect(previewFooter(body)).toBe(
    "Showing the start of the file — 12 more lines. Open it on the Mac to see the rest."
  );

  // One line longer than the character budget cannot sneak past it.
  const huge = "x".repeat(PREVIEW_MAX_CHARS + 500);
  const wide = filePreviewFrom({ path: "/repo/one.txt", content: huge } as never, "/repo/one.txt");
  const wideBody = previewBody(wide!);
  expect(wideBody.text.length).toBe(PREVIEW_MAX_CHARS);
  expect(wideBody.truncatedChars).toBe(500);
  expect(wideBody.truncatedLines).toBe(0);
  expect(previewFooter(wideBody)).toContain("500 more characters");
  expect(previewFooter(wideBody)).not.toContain("more lines");

  // A file that fits is untouched and says nothing.
  const small = filePreviewFrom({ path: "/repo/s.txt", content: "hi" } as never, "/repo/s.txt");
  expect(previewFooter(previewBody(small!))).toBe("");
});

test("the memo asks the Mac to skip an unchanged file", () => {
  const preview = filePreviewFrom(
    { path: "/repo/a.ts", content: "hello", byteLength: 5, mtimeMs: 42 } as never,
    "/repo/a.ts"
  );
  expect(previewMemo(preview!)).toEqual({ ifByteLength: 5, ifMtimeMs: 42 });
  const noMtime = filePreviewFrom({ path: "/repo/a.ts", content: "hello", byteLength: 5 } as never, "/repo/a.ts");
  expect(previewMemo(noMtime!)).toEqual({ ifByteLength: 5 });
});
