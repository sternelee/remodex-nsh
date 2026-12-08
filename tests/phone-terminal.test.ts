import { expect, test } from "nsh/test";
import {
  TERMINAL_VIEW_MAX_LINES,
  createTerminalBuffer,
  readableTerminalText,
  terminalInput,
  terminalStatusLine,
  terminalViewLines,
} from "../src/ui/phone-terminal";

test("colour and cursor escapes never reach the screen", () => {
  expect(readableTerminalText("\u001b[31merror\u001b[0m\r\n")).toBe("error\n");
  expect(readableTerminalText("\u001b[2K\u001b[1Gdone")).toBe("done");
  expect(readableTerminalText("\u001b]0;title\u0007text")).toBe("text");
  expect(readableTerminalText("a\u0007b")).toBe("ab");
});

test("a carriage return rewrites its line, CRLF does not", () => {
  // A progress bar redraws the same line; only the last state survives.
  expect(readableTerminalText("10%\r50%\r100%\n")).toBe("100%\n");
  expect(readableTerminalText("one\r\ntwo\r\n")).toBe("one\ntwo\n");
  expect(readableTerminalText("keep\rtail")).toBe("tail");
});

test("tabs align as two spaces and blank runs are preserved", () => {
  expect(readableTerminalText("a\tb")).toBe("a  b");
  expect(readableTerminalText("x\n\ny")).toBe("x\n\ny");
});

test("the buffer keeps the tail within its budget", () => {
  const buffer = createTerminalBuffer(32);
  buffer.append("first ");
  buffer.append("second ");
  buffer.append("third ");
  expect(buffer.received()).toBe("first second third ".length);
  const text = buffer.text();
  // Trimming only ever drops the oldest output.
  expect(text.endsWith("third ")).toBe(true);
  expect(text.length).toBeLessThanOrEqual(32);
  buffer.clear();
  expect(buffer.text()).toBe("");
  expect(buffer.received()).toBe(0);
});

test("appending an empty chunk changes nothing", () => {
  const buffer = createTerminalBuffer();
  buffer.append("x");
  buffer.append("");
  expect(buffer.text()).toBe("x");
  expect(buffer.received()).toBe(1);
});

test("the view shows the newest lines only", () => {
  const text = Array.from({ length: 5 }, (_, index) => `line ${index}`).join("\n");
  expect(terminalViewLines(text, 2)).toBe("line 3\nline 4");
  expect(terminalViewLines("short", 2)).toBe("short");
  expect(TERMINAL_VIEW_MAX_LINES).toBeGreaterThan(0);
});

test("commands carry exactly one newline", () => {
  expect(terminalInput("ls")).toBe("ls\n");
  expect(terminalInput("ls\n")).toBe("ls\n");
  expect(terminalInput("ls\r\n")).toBe("ls\n");
  expect(terminalInput("printf 'a\\n'")).toBe("printf 'a\\n'\n");
});

test("the status line counts lines and bytes", () => {
  expect(terminalStatusLine(true, 512, 3)).toBe("Shell running · 3 lines · 512 B");
  expect(terminalStatusLine(false, 2048, 1)).toBe("Shell stopped · 1 line · 2.0 KB");
});
