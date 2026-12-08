// The memory attribution envelope Codex appends to an answer.
//
// `<oai-mem-citation>` blocks name the memories an answer leaned on. They are
// metadata for the runtime, not prose: shown verbatim they appear as XML at the
// end of an answer. The envelope is dropped here, fenced code is left untouched
// (someone may be writing about the tag), and a half-streamed opening tag is
// held back so it never flashes on screen before it closes.

export interface VisibleAnswerOptions {
  /** While streaming, a trailing partial tag is hidden rather than shown. */
  streaming?: boolean;
}

const OPEN = "<oai-mem-citation>";
const CLOSE = "</oai-mem-citation>";

/** The answer as the reader should see it. */
export function visibleAnswerText(text: string, options: VisibleAnswerOptions = {}): string {
  if (!text || !text.includes("<")) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let inside = false;
  let fence: string | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const trimmed = line.trim();
    // A citation inside a fence is code the user asked for, so it stays.
    if (fence) {
      kept.push(line);
      if (trimmed.startsWith(fence)) fence = null;
      continue;
    }
    if (inside) {
      const closeAt = line.indexOf(CLOSE);
      if (closeAt === -1) continue;
      inside = false;
      const suffix = line.slice(closeAt + CLOSE.length);
      if (suffix.trim()) kept.push(suffix);
      continue;
    }
    const fenceMatch = /^(```+|~~~+)/.exec(trimmed);
    if (fenceMatch) {
      fence = fenceMatch[1]!;
      kept.push(line);
      continue;
    }
    const openAt = line.indexOf(OPEN);
    if (openAt === -1) {
      kept.push(line);
      continue;
    }
    const before = line.slice(0, openAt);
    const afterOpen = line.slice(openAt + OPEN.length);
    const closeAt = afterOpen.indexOf(CLOSE);
    if (closeAt !== -1) {
      const rest = afterOpen.slice(closeAt + CLOSE.length);
      const joined = `${before}${rest}`;
      if (joined.trim()) kept.push(joined);
      continue;
    }
    // An unclosed envelope swallows the rest of the answer.
    if (before.trim()) kept.push(before);
    inside = true;
  }

  const joined = kept.join("\n");
  return options.streaming ? holdBackPartialTag(joined) : joined.trim();
}

/** Hides a trailing fragment of the opening tag while the answer streams. */
function holdBackPartialTag(text: string): string {
  const lastBreak = text.lastIndexOf("\n");
  const tail = text.slice(lastBreak + 1).trim();
  if (!tail) return text;
  if (!tail.startsWith("<") || tail.startsWith(OPEN)) return text;
  if (OPEN.startsWith(tail)) return text.slice(0, lastBreak + 1);
  return text;
}
