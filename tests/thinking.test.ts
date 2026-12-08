// The reasoning disclosure is what keeps a long turn readable: the phone shows
// the phase headers and expands one on tap, exactly like the Swift parser.

import { expect, test } from "nsh/test";
import {
  compactActivityPreview,
  isSummaryOnly,
  normalizedThinkingContent,
  parseThinkingDisclosure,
  showsDisclosure,
  thinkingSectionHeader,
} from "../src/ui/thinking";

test("the streaming prefix and the separators are not reasoning", () => {
  expect(normalizedThinkingContent("Thinking...")).toBe("");
  expect(normalizedThinkingContent("Thinking...\n\n**Reading the log**\n\nlooking")).toBe(
    "**Reading the log**\n\nlooking",
  );
  expect(normalizedThinkingContent("thinking")).toBe("");
  // A separator glued to the next anchor would swallow that anchor's line.
  expect(normalizedThinkingContent("body<!-- -->**Next phase**")).toBe("body<!-- -->\n\n**Next phase**");
});

test("bold phase anchors become sections, preamble joins the first", () => {
  const content = parseThinkingDisclosure(
    "opening line\n\n**Planning the change**\n\nweighing options\n\n**Writing the code**\n\nediting files",
  );
  expect(content.sections.map((section) => section.title)).toEqual([
    "Planning the change",
    "Writing the code",
  ]);
  expect(content.sections[0]?.detail).toBe("opening line\n\nweighing options");
  expect(content.sections[1]?.detail).toBe("editing files");
  expect(showsDisclosure(content)).toBe(true);
  expect(isSummaryOnly(content)).toBe(false);
});

test("repeated snapshots of one phase collapse into the longest detail", () => {
  const content = parseThinkingDisclosure(
    "**Planning**\n\nweigh\n\n**Planning**\n\nweighing options\n\n**Planning**\n\nweighing options",
  );
  expect(content.sections.length).toBe(1);
  expect(content.sections[0]?.detail).toBe("weighing options");
  expect(content.sections[0]?.id).toBe("0-Planning");
});

test("a title-only summary is recognised as such", () => {
  const content = parseThinkingDisclosure("**Planning the change**\n\n<!-- -->\n\n**Writing the code**\n\n<!-- -->");
  expect(content.sections.map((section) => section.title)).toEqual(["Planning the change", "Writing the code"]);
  expect(isSummaryOnly(content)).toBe(true);
});

test("reasoning with no anchors stays one block of fallback text", () => {
  const content = parseThinkingDisclosure("just some prose about the tests");
  expect(content.sections).toEqual([]);
  expect(showsDisclosure(content)).toBe(false);
  expect(content.fallbackText).toBe("just some prose about the tests");
});

test("an all-activity snapshot collapses to its last line", () => {
  // Only a snapshot whose every line is a tool trace collapses; one stray line of
  // prose means the model was reasoning, so the block stays a reasoning block.
  expect(compactActivityPreview("running npm test\ncompleted npm build\nread src/a.ts")).toBe("read src/a.ts");
  expect(compactActivityPreview("running npm test\nrunning npm build\necho done")).toBe(null);
  expect(compactActivityPreview("running npm test")).toBe("running npm test");
  expect(compactActivityPreview("weighting the two options")).toBe(null);
  expect(compactActivityPreview("running npm test\nand then some detail")).toBe("running npm test");
  expect(compactActivityPreview("")).toBe(null);
});

test("a section header falls back to its first line of detail", () => {
  expect(thinkingSectionHeader({ id: "0", title: "Planning", detail: "weighing" })).toBe("Planning");
  expect(thinkingSectionHeader({ id: "0", title: "", detail: "weighing\nmore" })).toBe("weighing");
  const long = "x".repeat(200);
  expect(thinkingSectionHeader({ id: "0", title: "", detail: long }).length).toBe(80);
});
