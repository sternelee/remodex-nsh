import { expect, test } from "nsh/test";
import { insideCodeFence, streamingMarkdownSafe } from "../src/ui/phone-streaming";

test("an open fence is closed so the rest of the screen is not swallowed", () => {
  const text = "Here you go:\n```ts\nconst a = 1;";
  expect(streamingMarkdownSafe(text)).toBe(`${text}\n\`\`\``);
  expect(insideCodeFence(text)).toBe(true);
  const closed = "```ts\nconst a = 1;\n```\nAfter";
  expect(streamingMarkdownSafe(closed)).toBe(closed);
  expect(insideCodeFence(closed)).toBe(false);
});

test("an open bold span is closed once it has content", () => {
  expect(streamingMarkdownSafe("This is **import")).toBe("This is **import**");
  expect(streamingMarkdownSafe("This is **bold** and **more")).toBe("This is **bold** and **more**");
});

test("a bare trailing opener is held back until content arrives", () => {
  expect(streamingMarkdownSafe("This is **")).toBe("This is ");
  expect(streamingMarkdownSafe("Run `")).toBe("Run ");
  expect(streamingMarkdownSafe("plain text")).toBe("plain text");
});

test("an open code span is closed, and does not turn into bold", () => {
  expect(streamingMarkdownSafe("Call `bridge.")).toBe("Call `bridge.`");
  expect(streamingMarkdownSafe("Use `a ** b")).toBe("Use `a ** b`");
});

test("markup inside a fence is left alone", () => {
  const text = "```\nconst s = \"**open\";\n";
  expect(streamingMarkdownSafe(text)).toBe(`${text}\n\`\`\``);
});

test("a paragraph break resets the inline span state", () => {
  expect(streamingMarkdownSafe("opened **here\n\nand closed** there")).toBe("opened **here\n\nand closed** there");
});
