// Making a half-streamed markdown answer render as it is written.
//
// While a reply streams, its markers arrive before the content that closes them:
// `**bold` shows the asterisks, then collapses into bold once the closing pair
// lands, and an open ``` fence swallows the rest of the screen into a raw code
// block. Neither can be fixed after the fact, so the text is made renderable
// here: a span with content gets a virtual closer, and a bare trailing opener is
// held back until there is something to style.

/** Rewrites streaming markdown so it renders without flashing raw markers. */
export function streamingMarkdownSafe(text: string): string {
  if (!text) return text;
  const body = closeOpenFence(text);
  if (body !== text) return body;
  return closeInlineSpans(text);
}

/** Whether the text ends inside a fenced code block. */
export function insideCodeFence(text: string): boolean {
  let open: string | null = null;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    const match = /^(```+|~~~+)/.exec(trimmed);
    if (!match) continue;
    if (open === null) open = match[1]!;
    else if (trimmed.startsWith(open)) open = null;
  }
  return open !== null;
}

function closeOpenFence(text: string): string {
  let open: string | null = null;
  const lines = text.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    const match = /^(```+|~~~+)/.exec(trimmed);
    if (!match) continue;
    if (open === null) open = match[1]!;
    else if (trimmed.startsWith(open)) open = null;
  }
  if (open === null) return text;
  return `${text}\n${open}`;
}

function closeInlineSpans(text: string): string {
  if (insideCodeFence(text)) return text;
  const lastBreak = text.lastIndexOf("\n");
  const head = text.slice(0, lastBreak + 1);
  const tail = text.slice(lastBreak + 1);
  if (!tail.trim()) return text;
  // Code spans first: a `**` inside a `code span` is literal, not bold, so a
  // change to the code span ends the decision for this line.
  const code = balance(tail, "`");
  if (code.changed) return `${head}${code.text}`;
  return `${head}${balance(tail, "**").text}`;
}

/**
 * Whether the marker at `index` opens a span. A marker pressed against the word
 * before it (`closed** there`) is a closer; one after a space or at the start of
 * a line opens. Without this an answer that closes a span opened in an earlier
 * paragraph would get an extra marker glued onto it.
 */
function opensSpan(line: string, index: number): boolean {
  const before = index === 0 ? "" : line[index - 1]!;
  return before === "" || /\s|[([{>'"`*_~-]/.test(before);
}

/**
 * Closes the last open span on this line, or holds a bare opener back until it
 * has content. `changed` is false when this marker's spans were already balanced,
 * so the caller knows to keep looking at the next marker.
 */
function balance(line: string, marker: string): { text: string; changed: boolean } {
  const positions: number[] = [];
  let index = 0;
  while (index < line.length) {
    const found = line.indexOf(marker, index);
    if (found === -1) break;
    // A single backtick must not be confused with the first half of a pair.
    if (marker === "`" && line[found + 1] === "`") {
      index = found + 2;
      continue;
    }
    positions.push(found);
    index = found + marker.length;
  }
  let openAt: number | null = null;
  for (const position of positions) {
    if (openAt === null) {
      if (opensSpan(line, position)) openAt = position;
      continue;
    }
    openAt = null;
  }
  if (openAt === null) return { text: line, changed: false };
  const content = line.slice(openAt + marker.length);
  if (!content.trim()) return { text: line.slice(0, openAt), changed: true };
  return { text: `${line}${marker}`, changed: true };
}
