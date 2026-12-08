// Reasoning arrives as a stream of Markdown snapshots whose only structure is the
// bold summary anchors Codex puts between phases ("**Planning the change**").
// This module reads those snapshots into collapsible sections, matching
// ThinkingDisclosureParser.swift so the phone shows the same short headers.

export interface ThinkingSection {
  id: string;
  title: string;
  detail: string;
}

export interface ThinkingDisclosure {
  sections: ThinkingSection[];
  fallbackText: string;
}

/** Anchors that mean "this snapshot is a tool trace, not reasoning". */
const COMPACT_ACTIVITY_PREFIXES = [
  "running ",
  "completed ",
  "failed ",
  "stopped ",
  "read ",
  "search ",
  "searched ",
  "exploring ",
  "list ",
  "listing ",
  "open ",
  "opened ",
  "find ",
  "finding ",
  "edit ",
  "edited ",
  "write ",
  "wrote ",
  "apply ",
  "applied ",
];

/** A standalone bold line: the phase title the disclosure shows. */
const SUMMARY_LINE = /^\s*\*\*(.+?)\*\*\s*$/;

const SUMMARY_BOUNDARY = /<!--\s*-->\s*(?=\*\*)/g;

const INVISIBLE_COMMENT = /^<!--[\s\S]*-->$/;

export function showsDisclosure(content: ThinkingDisclosure): boolean {
  return content.sections.length > 0;
}

/** Whether every section is a bare title, with no reasoning under it. */
export function isSummaryOnly(content: ThinkingDisclosure): boolean {
  return content.sections.length > 0 && content.sections.every((section) => section.detail === "");
}

/**
 * The body to read once the transport-level noise is gone: the streaming
 * `Thinking...` prefix and the empty HTML comments Codex writes as separators.
 */
export function normalizedThinkingContent(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return "";
  // A separator glued to the next anchor would swallow that anchor's line.
  const repaired = trimmed.replace(SUMMARY_BOUNDARY, "<!-- -->\n\n");
  if (repaired.toLowerCase().startsWith("thinking...")) {
    return repaired.slice("thinking...".length).trim();
  }
  if (repaired.toLowerCase() === "thinking") return "";
  return repaired;
}

function joinedThinkingBlock(lines: string[]): string {
  return lines
    .filter((line) => {
      const trimmed = line.trim();
      return !(trimmed.startsWith("<!--") && INVISIBLE_COMMENT.test(trimmed));
    })
    .join("\n")
    .trim();
}

function summaryTitle(line: string): string | null {
  const match = SUMMARY_LINE.exec(line);
  if (!match) return null;
  const title = (match[1] ?? "").trim();
  return title ? title : null;
}

/** Streaming snapshots repeat a title; keep one section with the longest detail. */
function coalesceAdjacentSections(sections: ThinkingSection[]): ThinkingSection[] {
  const collapsed: ThinkingSection[] = [];
  for (const section of sections) {
    const previous = collapsed[collapsed.length - 1];
    if (!previous || previous.title !== section.title) {
      collapsed.push(section);
      continue;
    }
    let mergedDetail: string;
    if (previous.detail === section.detail || section.detail === "") {
      mergedDetail = previous.detail;
    } else if (previous.detail === "" || section.detail.includes(previous.detail)) {
      mergedDetail = section.detail;
    } else if (previous.detail.includes(section.detail)) {
      mergedDetail = previous.detail;
    } else {
      mergedDetail = [previous.detail, section.detail].filter((part) => part !== "").join("\n\n");
    }
    collapsed[collapsed.length - 1] = {
      id: previous.id,
      title: previous.title,
      detail: mergedDetail,
    };
  }
  return collapsed;
}

/**
 * Splits a reasoning snapshot into its bold-anchored phases. Text before the
 * first anchor belongs to that first phase, so nothing a model wrote is lost.
 */
export function parseThinkingDisclosure(rawText: string): ThinkingDisclosure {
  const normalized = normalizedThinkingContent(rawText);
  if (!normalized) return { sections: [], fallbackText: "" };

  const lines = normalized.split("\n");
  const preamble: string[] = [];
  const sections: ThinkingSection[] = [];
  let currentTitle: string | null = null;
  let currentDetail: string[] = [];

  const flush = () => {
    if (currentTitle === null) return;
    sections.push({
      id: `${sections.length}-${currentTitle}`,
      title: currentTitle,
      detail: joinedThinkingBlock(currentDetail),
    });
    currentDetail = [];
  };

  for (const line of lines) {
    const title = summaryTitle(line);
    if (title) {
      flush();
      currentTitle = title;
      continue;
    }
    if (currentTitle === null) preamble.push(line);
    else currentDetail.push(line);
  }
  flush();

  if (sections.length === 0) return { sections: [], fallbackText: normalized };

  const intro = joinedThinkingBlock(preamble);
  if (intro) {
    const first = sections[0]!;
    sections[0] = {
      id: first.id,
      title: first.title,
      detail: [intro, first.detail].filter((part) => part !== "").join("\n\n"),
    };
  }
  return { sections: coalesceAdjacentSections(sections), fallbackText: normalized };
}

/**
 * The one line to show instead of a reasoning block when the snapshot is only a
 * tool trace ("running npm test"), and `null` when it is real reasoning.
 */
export function compactActivityPreview(normalizedText: string): string | null {
  const lines = normalizedText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines.length === 0) return null;
  const activity = lines.filter((line) => {
    const lowered = line.toLowerCase();
    return COMPACT_ACTIVITY_PREFIXES.some((prefix) => lowered.startsWith(prefix));
  });
  // Wrapped command previews keep their prefix on the first line only.
  if (activity.length !== lines.length) {
    return activity.length === 1 ? activity[0]! : null;
  }
  return activity[activity.length - 1] ?? null;
}

/** The header a collapsed section shows: the title, or its first detail line. */
export function thinkingSectionHeader(section: ThinkingSection): string {
  if (section.title) return section.title;
  const first = section.detail.split("\n")[0] ?? "";
  return first.length > 80 ? `${first.slice(0, 79)}…` : first;
}
