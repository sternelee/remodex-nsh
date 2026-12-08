import { expect, test } from "nsh/test";
import { parseMermaidFlow, segmentMarkdown } from "../src/ui/phone-mermaid";

test("a mermaid fence is lifted out of the prose around it", () => {
  const text = ["Here is the flow:", "```mermaid", "graph TD", "A[Start] --> B[End]", "```", "That's it."].join("\n");
  const segments = segmentMarkdown(text);
  expect(segments.map((segment) => segment.kind)).toEqual(["markdown", "mermaid", "markdown"]);
  expect(segments[1]?.text).toBe("graph TD\nA[Start] --> B[End]");
  expect(segments[0]?.text).toBe("Here is the flow:");
});

test("other fences stay markdown, fence and all", () => {
  const text = "```ts\nconst a = 1;\n```";
  const segments = segmentMarkdown(text);
  expect(segments.length).toBe(1);
  expect(segments[0]?.kind).toBe("markdown");
  expect(segments[0]?.text).toContain("const a = 1;");
});

test("an unterminated mermaid fence is still a diagram", () => {
  const segments = segmentMarkdown("```mermaid\ngraph LR\nA --> B");
  expect(segments.map((segment) => segment.kind)).toContain("mermaid");
  expect(segments[1]?.text ?? segments[0]?.text).toContain("graph LR");
});

test("text with no fence is one markdown segment", () => {
  const segments = segmentMarkdown("just prose");
  expect(segments.length).toBe(1);
  expect(segments[0]?.kind).toBe("markdown");
});

test("a simple chain parses into boxes and arrows", () => {
  const flow = parseMermaidFlow(["graph TD", "A[Receive] --> B[Parse]", "B --> C[Reply]"].join("\n"));
  expect(flow).not.toBe(null);
  expect(flow!.direction).toBe("down");
  expect(flow!.nodes.map((node) => node.id)).toEqual(["A", "B", "C"]);
  expect(flow!.nodes[0]?.label).toBe("Receive");
  expect(flow!.nodes[1]?.label).toBe("Parse");
  expect(flow!.edges.length).toBe(2);
  expect(flow!.edges[1]).toEqual({ from: "B", to: "C", label: null });
});

test("the direction word is honoured", () => {
  expect(parseMermaidFlow("flowchart LR\nA-->B")!.direction).toBe("right");
  expect(parseMermaidFlow("graph RL\nA-->B")!.direction).toBe("left");
  expect(parseMermaidFlow("graph BT\nA-->B")!.direction).toBe("up");
  expect(parseMermaidFlow("graph TB\nA-->B")!.direction).toBe("down");
});

test("an arrow label is kept", () => {
  const flow = parseMermaidFlow("graph TD\nA -->|yes| B");
  expect(flow!.edges[0]?.label).toBe("yes");
});

test("quoted labels keep their spaces", () => {
  const flow = parseMermaidFlow('graph TD\nA["Start here"] --> B[Done]');
  expect(flow!.nodes[0]?.label).toBe("Start here");
});

test("a branching diagram is refused rather than drawn wrong", () => {
  expect(parseMermaidFlow("graph TD\nA --> B\nA --> C")).toBe(null);
  expect(parseMermaidFlow("graph TD\nsubgraph one\nA --> B\nend")).toBe(null);
});

test("other diagram kinds are refused", () => {
  expect(parseMermaidFlow("sequenceDiagram\nA->>B: hi")).toBe(null);
  expect(parseMermaidFlow("pie title Pets\n\"Dogs\": 3")).toBe(null);
  expect(parseMermaidFlow("")).toBe(null);
});

test("comments and blank lines are ignored", () => {
  const flow = parseMermaidFlow("graph TD\n%% a note\n\nA --> B\n");
  expect(flow!.nodes.length).toBe(2);
});
