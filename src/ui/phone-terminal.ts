// The phone's view of the shell running on the Mac.
//
// The Mac's terminal handler streams raw shell bytes, escape sequences and all.
// A text view cannot interpret them, so the phone keeps a buffer and renders a
// readable projection: control sequences dropped, carriage returns resolved into
// the line they rewrite, and the tail kept within a fixed budget.

/** Characters kept from the stream; older output scrolls off. */
export const TERMINAL_BUFFER_MAX_CHARS = 120_000;
/** Lines a phone screen shows at once. */
export const TERMINAL_VIEW_MAX_LINES = 400;

export interface TerminalBuffer {
  /** Adds a chunk of raw shell output. */
  append(chunk: string): void;
  /** The readable projection of everything received so far. */
  text(): string;
  /** Drops the buffer. */
  clear(): void;
  /** Bytes received since the buffer was last cleared, for a status line. */
  received(): number;
}

export function createTerminalBuffer(maxChars = TERMINAL_BUFFER_MAX_CHARS): TerminalBuffer {
  let raw = "";
  let total = 0;
  return {
    append(chunk: string) {
      if (!chunk) return;
      total += chunk.length;
      raw += chunk;
      // Trim in blocks so a long-running shell does not copy on every keystroke.
      if (raw.length > maxChars * 2) raw = raw.slice(-maxChars);
    },
    text() {
      return readableTerminalText(raw.slice(-maxChars));
    },
    clear() {
      raw = "";
      total = 0;
    },
    received() {
      return total;
    },
  };
}

/**
 * Turns raw terminal output into lines a text view can show.
 *
 * Escape sequences are removed rather than rendered; `\r` rewrites the pending
 * line the way a terminal would (progress bars and spinners collapse to their
 * final state), and tabs become two spaces so columns stay aligned.
 */
export function readableTerminalText(raw: string): string {
  const withoutControls = raw
    // CSI: ESC [ … final byte in @-~
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    // OSC: ESC ] … terminated by BEL or ST
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    // Other two-byte escapes (ESC ( B, ESC =, ESC >, …)
    .replace(/\u001b[@-_]/g, "")
    // Remaining C0 controls except tab, newline and carriage return.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");

  // CRLF is one line break, not an empty line; a lone CR rewrites its line.
  return withoutControls
    .replace(/\t/g, "  ")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const rewrite = line.lastIndexOf("\r");
      return rewrite === -1 ? line : line.slice(rewrite + 1);
    })
    .join("\n");
}

/** The tail of the buffer, newest last, capped at `limit` lines. */
export function terminalViewLines(text: string, limit = TERMINAL_VIEW_MAX_LINES): string {
  const lines = text.split("\n");
  if (lines.length <= limit) return text;
  return lines.slice(-limit).join("\n");
}

/** What a command field should send: the text plus the Enter the shell expects. */
export function terminalInput(text: string): string {
  // A command line is text the shell receives as typed; only the trailing
  // carriage return a keyboard would add is normalised.
  const line = text.replace(/[\r\n]+$/, "");
  return `${line}\n`;
}

/** One-line status for the terminal card. */
export function terminalStatusLine(running: boolean, received: number, lineCount: number): string {
  const size = received >= 1024 ? `${(received / 1024).toFixed(1)} KB` : `${received} B`;
  const where = running ? "Shell running" : "Shell stopped";
  return `${where} · ${lineCount} line${lineCount === 1 ? "" : "s"} · ${size}`;
}
