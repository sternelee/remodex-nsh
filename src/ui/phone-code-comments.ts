// `::code-comment{…}` directives the reviewer writes inline in its prose.
//
// A review answer arrives as sentences with machine-readable findings embedded
// in them: `::code-comment{title="[P1] Unbounded read" body="…" file="src/a.ts"
// start=12 end=18}`. Left alone those directives are noise in the middle of a
// paragraph; parsed out, each one becomes a card that names the file, the line
// range and the severity, which is what makes a review answer usable on a phone.

export interface CodeCommentFinding {
  id: string;
  title: string;
  body: string;
  file: string;
  startLine: number | null;
  endLine: number | null;
  /** 1 is the most urgent; null when the directive did not say. */
  priority: number | null;
  confidence: number | null;
}

export interface CodeCommentContent {
  findings: CodeCommentFinding[];
  /** The prose that is left once the directives are gone. */
  text: string;
}

const DIRECTIVE_OPEN = "::code-comment{";

/** Findings in a message body, plus the prose around them. */
export function parseCodeComments(raw: string): CodeCommentContent {
  if (!raw || !raw.includes(DIRECTIVE_OPEN)) return { findings: [], text: raw };
  const findings: CodeCommentFinding[] = [];
  let rest = "";
  let index = 0;
  while (index < raw.length) {
    const start = raw.indexOf(DIRECTIVE_OPEN, index);
    if (start === -1) {
      rest += raw.slice(index);
      break;
    }
    rest += raw.slice(index, start);
    const payload = readDirectivePayload(raw, start + DIRECTIVE_OPEN.length);
    if (!payload) {
      // An unterminated directive is prose the user typed, not a finding.
      rest += raw.slice(start);
      break;
    }
    const finding = findingFromAttributes(parseAttributes(payload.value));
    // A directive missing a required attribute is not a finding, but it is still
    // something the model wrote: keep it visible instead of dropping text.
    if (finding) findings.push(finding);
    else rest += raw.slice(start, payload.end);
    index = payload.end;
  }
  return { findings, text: collapseBlankLines(rest) };
}

/** `P1 · src/a.ts:12-18`, the one line a card leads with. */
export function findingLabel(finding: CodeCommentFinding): string {
  const priority = finding.priority === null ? "" : `P${finding.priority} · `;
  return `${priority}${findingLocation(finding)}`;
}

/** `src/a.ts:12-18`, or the bare path when the directive named no lines. */
export function findingLocation(finding: CodeCommentFinding): string {
  const { startLine, endLine } = finding;
  if (startLine === null) return finding.file;
  if (endLine === null || endLine === startLine) return `${finding.file}:${startLine}`;
  return `${finding.file}:${startLine}-${endLine}`;
}

/** Findings worst first, then by file, then by line: the order a reader wants. */
export function sortFindings(findings: CodeCommentFinding[]): CodeCommentFinding[] {
  return [...findings].sort((left, right) => {
    const leftPriority = left.priority ?? 99;
    const rightPriority = right.priority ?? 99;
    if (leftPriority !== rightPriority) return leftPriority - rightPriority;
    if (left.file !== right.file) return left.file.localeCompare(right.file);
    return (left.startLine ?? 0) - (right.startLine ?? 0);
  });
}

function readDirectivePayload(raw: string, from: number): { value: string; end: number } | null {
  let depth = 1;
  let inQuote = false;
  let escaped = false;
  for (let index = from; index < raw.length; index += 1) {
    const character = raw[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) continue;
    if (character === "{") depth += 1;
    if (character === "}") {
      depth -= 1;
      if (depth === 0) return { value: raw.slice(from, index), end: index + 1 };
    }
  }
  return null;
}

function parseAttributes(payload: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  let index = 0;
  while (index < payload.length) {
    const equals = payload.indexOf("=", index);
    if (equals === -1) break;
    const key = payload.slice(index, equals).trim();
    if (!key || !/^[A-Za-z][\w-]*$/.test(key)) {
      index = equals + 1;
      continue;
    }
    if (payload[equals + 1] === '"') {
      const value = readQuoted(payload, equals + 2);
      if (!value) break;
      attributes[key] = value.value;
      index = value.end;
      continue;
    }
    let end = equals + 1;
    while (end < payload.length && !/\s/.test(payload[end]!)) end += 1;
    attributes[key] = payload.slice(equals + 1, end);
    index = end;
  }
  return attributes;
}

function readQuoted(raw: string, from: number): { value: string; end: number } | null {
  let value = "";
  let escaped = false;
  for (let index = from; index < raw.length; index += 1) {
    const character = raw[index];
    if (escaped) {
      value += character;
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character === '"') return { value, end: index + 1 };
    value += character;
  }
  return null;
}

function findingFromAttributes(attributes: Record<string, string>): CodeCommentFinding | null {
  const title = attributes.title?.trim() ?? "";
  const body = attributes.body?.trim() ?? "";
  const file = attributes.file?.trim() ?? "";
  if (!title || !body || !file) return null;
  const inferred = /^\s*\[P(\d+)\]/i.exec(title);
  const explicitPriority = toInteger(attributes.priority);
  const startLine = toInteger(attributes.start);
  const endLine = toInteger(attributes.end);
  const confidence = toNumber(attributes.confidence);
  return {
    id: `${file}|${startLine ?? -1}|${endLine ?? -1}|${title}`,
    title: stripPriorityPrefix(title),
    body,
    file,
    startLine,
    endLine,
    priority: explicitPriority ?? (inferred ? Number(inferred[1]) : null),
    confidence,
  };
}

function stripPriorityPrefix(title: string): string {
  const stripped = title.replace(/^\s*\[P\d+\]\s*/i, "").trim();
  return stripped || title;
}

function toInteger(value: string | undefined): number | null {
  if (value === undefined || !/^-?\d+$/.test(value.trim())) return null;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function toNumber(value: string | undefined): number | null {
  if (value === undefined || !/^-?\d+(\.\d+)?$/.test(value.trim())) return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function collapseBlankLines(text: string): string {
  return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
