import { expect, test } from "nsh/test";
import { visibleAnswerText } from "../src/ui/phone-citations";

test("a citation envelope leaves the answer", () => {
  const text = "Fixed it.\n<oai-mem-citation>\nmemory: user prefers small diffs\n</oai-mem-citation>\nDone.";
  expect(visibleAnswerText(text)).toBe("Fixed it.\nDone.");
});

test("a one-line envelope keeps the words around it", () => {
  expect(visibleAnswerText('Start <oai-mem-citation>x</oai-mem-citation> end')).toBe("Start  end");
  expect(visibleAnswerText("only <oai-mem-citation>x</oai-mem-citation>")).toBe("only");
});

test("the tag inside a fence is code, not metadata", () => {
  const text = "```\n<oai-mem-citation>\n```\nreal answer";
  expect(visibleAnswerText(text)).toBe(text);
});

test("an unclosed envelope swallows the rest, keeping the prose before it", () => {
  expect(visibleAnswerText("Answer.\n<oai-mem-citation>\nmemory: a\nmemory: b")).toBe("Answer.");
});

test("a half-streamed tag is held back until it can be judged", () => {
  expect(visibleAnswerText("Answer.\n<oai-mem", { streaming: true })).toBe("Answer.\n");
  // The full tag is the envelope opening: the metadata behind it stays hidden.
  expect(visibleAnswerText("Answer.\n<oai-mem-citation>", { streaming: true })).toBe("Answer.");
  expect(visibleAnswerText("Answer.\n2 < 3 apples", { streaming: true })).toBe("Answer.\n2 < 3 apples");
  expect(visibleAnswerText("plain text", { streaming: true })).toBe("plain text");
});

test("text without any tag is returned untouched", () => {
  const text = "no markup here\nnot even a bracket";
  expect(visibleAnswerText(text)).toBe(text);
  expect(visibleAnswerText("")).toBe("");
});
