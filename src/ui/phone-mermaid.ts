// Mermaid blocks inside an answer.
//
// Codex writes diagrams as ```mermaid fences. Drawn as a code block they are just
// more source on a phone screen, so they are pulled out of the markdown and shown
// as the shape they describe: a chain of boxes in the declared direction. Anything
// past a chain (branches, subgraphs, sequence diagrams) keeps its source, since a
// wrong picture is worse than an honest one.

export type AnswerSegment = { kind: "markdown"; text: string } | { kind: "mermaid"; text: string };

export interface FlowNode {
  id: string;
  label: string;
}

export interface FlowEdge {
  from: string;
  to: string;
  /** The `|label|` on the arrow, when the diagram gives one. */
  label: string | null;
}

export interface MermaidFlow {
  direction: "down" | "right" | "left" | "up";
  nodes: FlowNode[];
  edges: FlowEdge[];
}

const FENCE = /^\s*(```+|~~~+)\s*([\w-]*)\s*$/;

/** Splits an answer into prose and diagram fences, in order. */
export function segmentMarkdown(text: string): AnswerSegment[] {
  if (!text.includes("```") && !text.includes("~~~")) return [{ kind: "markdown", text }];
  const lines = text.split("\n");
  const segments: AnswerSegment[] = [];
  let prose: string[] = [];
  let fence: { marker: string; language: string; body: string[] } | null = null;

  for (const line of lines) {
    const match = FENCE.exec(line);
    if (fence) {
      if (match && match[1]!.startsWith(fence.marker)) {
        const captured = prose;
        prose = [];
        pushSegment(segments, captured, fence);
        fence = null;
        continue;
      }
      fence.body.push(line);
      continue;
    }
    if (match) {
      fence = { marker: match[1]!, language: match[2]!.toLowerCase(), body: [] };
      continue;
    }
    prose.push(line);
  }
  if (fence) {
    // An unterminated fence is still a fence: the language decides what it is.
    const captured = prose;
    prose = [];
    pushSegment(segments, captured, fence);
  }
  if (prose.length) segments.push({ kind: "markdown", text: prose.join("\n") });
  return segments.filter((segment) => segment.text.trim().length > 0 || segment.kind === "mermaid");
}

function pushSegment(
  segments: AnswerSegment[],
  prose: string[],
  fence: { marker: string; language: string; body: string[] }
): void {
  const body = fence.body.join("\n");
  if (fence.language === "mermaid") {
    if (prose.length) segments.push({ kind: "markdown", text: prose.join("\n") });
    segments.push({ kind: "mermaid", text: body });
    return;
  }
  // Any other fence is prose: it goes back in exactly as it arrived, marker and all.
  const reopened = `${fence.marker}${fence.language}`;
  segments.push({ kind: "markdown", text: [...prose, reopened, body, fence.marker].join("\n") });
}

/**
 * A linear flowchart, or null when the diagram is anything more than a chain.
 * `A[Text] --> B[Text]` is the shape Codex reaches for most often.
 */
export function parseMermaidFlow(source: string): MermaidFlow | null {
  const body = source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("%%"));
  if (!body.length) return null;

  const header = /^(?:graph|flowchart)\s+(TD|TB|BT|LR|RL)\b/i.exec(body[0]!);
  if (!header) return null;

  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const labels = new Map<string, string>();
  const ensure = (id: string, label: string | null): void => {
    if (!labels.has(id)) labels.set(id, label ?? id);
    if (!nodes.some((node) => node.id === id)) nodes.push({ id, label: label ?? id });
  };

  for (const line of body.slice(1)) {
    if (/^(subgraph|end|classDef|class|style|linkStyle|click)\b/i.test(line)) return null;
    const chain = parseChainLine(line);
    if (!chain) return null;
    chain.nodes.forEach((node, index) => ensure(node.id, node.label));
    if (chain.nodes.length === 1) continue;
    for (let index = 0; index + 1 < chain.nodes.length; index += 1) {
      edges.push({
        from: chain.nodes[index]!.id,
        to: chain.nodes[index + 1]!.id,
        label: chain.labels[index] ?? null,
      });
    }
  }

  if (!nodes.length) return null;
  // More arrows than a chain means the picture needs a real layout engine.
  const chained = isChain(nodes.length, edges);
  if (!chained) return null;

  return { direction: directionOf(header[1]!.toUpperCase()), nodes, edges };
}

/** True when every node has at most one edge in and one out, and all are reachable. */
function isChain(nodeCount: number, edges: FlowEdge[]): boolean {
  if (!edges.length) return nodeCount === 1;
  if (edges.length !== nodeCount - 1) return false;
  const outgoing = new Map<string, number>();
  const incoming = new Map<string, number>();
  for (const edge of edges) {
    outgoing.set(edge.from, (outgoing.get(edge.from) ?? 0) + 1);
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
  }
  for (const count of outgoing.values()) if (count > 1) return false;
  for (const count of incoming.values()) if (count > 1) return false;
  return true;
}

function directionOf(raw: string): MermaidFlow["direction"] {
  if (raw === "LR") return "right";
  if (raw === "RL") return "left";
  if (raw === "BT") return "up";
  return "down";
}

const ARROW = /(-->|---|===>|==>|-.->|--x|--o)/;

/** `A[x] -->|yes| B[y]` → the nodes in order and the label on each arrow. */
function parseChainLine(line: string): { nodes: FlowNode[]; labels: (string | null)[] } | null {
  const source = line.replace(/;$/, "").trim();
  const parts: string[] = [];
  const labels: (string | null)[] = [];
  let rest = source;
  for (;;) {
    const arrow = ARROW.exec(rest);
    if (!arrow) {
      parts.push(rest);
      break;
    }
    parts.push(rest.slice(0, arrow.index));
    rest = rest.slice(arrow.index + arrow[0].length);
    const label = /^\s*\|([^|]*)\|/.exec(rest);
    labels.push(label ? label[1]!.trim() : null);
    if (label) rest = rest.slice(label[0].length);
  }
  const nodes: FlowNode[] = [];
  for (const part of parts) {
    const node = parseNode(part);
    if (!node) return null;
    nodes.push(node);
  }
  if (!nodes.length) return null;
  return { nodes, labels };
}

/** `A`, `A[Label]`, `A(Label)`, `A{Label}`, `A["Label"]` → id and label. */
function parseNode(raw: string): FlowNode | null {
  const text = raw.trim().replace(/;$/, "");
  if (!text) return null;
  const match = /^([\w-]+)\s*(?:\[([^\]]*)\]|\(([^)]*)\)|\{([^}]*)\})?$/.exec(text);
  if (!match) return null;
  const id = match[1]!;
  const label = unquote(match[2] ?? match[3] ?? match[4] ?? "");
  return { id, label: label || id };
}

function unquote(raw: string): string {
  const trimmed = raw.trim();
  const match = /^"([\s\S]*)"$/.exec(trimmed) ?? /^'([\s\S]*)'$/.exec(trimmed);
  return (match ? match[1]! : trimmed).trim();
}
