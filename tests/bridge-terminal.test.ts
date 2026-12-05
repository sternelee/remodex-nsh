import { expect, test } from "nsh/test";
import { createTerminalHandler, createTerminalOperations } from "../src/bridge/terminal";
import type { BridgeRpcRequest } from "../src/bridge/router";

function fakeShell() {
  const written: string[] = [];
  let killed = 0;
  let stdout: ((chunk: string) => void) | null = null;
  let onExit: ((result: { code?: number | null; signal?: string | null }) => void) | null = null;
  const spawns: Array<{ command: string; args: string[] }> = [];
  return {
    written,
    spawns,
    killed: () => killed,
    emit: (chunk: string) => stdout?.(chunk),
    exit: (code: number) => onExit?.({ code, signal: null }),
    spawn: (command: string, args: string[]) => {
      spawns.push({ command, args });
      return {
        write: (text: string) => {
          written.push(text);
        },
        kill: () => {
          killed += 1;
        },
        onStdout: (handler: (chunk: string) => void) => {
          stdout = handler;
        },
        onStderr: () => {},
        onExit: (handler: (result: { code?: number | null; signal?: string | null }) => void) => {
          onExit = handler;
        },
      };
    },
  };
}

test("the terminal starts a shell, streams output and buffers it", () => {
  const shell = fakeShell();
  const chunks: string[] = [];
  const terminal = createTerminalOperations({
    spawn: shell.spawn,
    onOutput: (chunk) => chunks.push(chunk),
  });

  expect(terminal.status().running).toBe(false);
  const started = terminal.start();
  expect(started.running).toBe(true);
  expect(started.shell).toBe("/bin/zsh");
  expect(shell.spawns[0]?.args[0]).toBe("-i");

  shell.emit("$ ls\r\nsrc\r\n");
  expect(chunks.join("")).toContain("src");
  expect(terminal.buffer()).toContain("src");

  terminal.write("pwd\n");
  expect(shell.written[0]).toBe("pwd\n");

  shell.exit(0);
  expect(terminal.status().running).toBe(false);
  expect(chunks.join("")).toContain("[shell exited with 0]");
});

test("terminal handler forwards writes and reports missing data", async () => {
  const shell = fakeShell();
  const terminal = createTerminalOperations({ spawn: shell.spawn });
  const sent: string[] = [];
  const context = {
    send: (text: string) => {
      sent.push(text);
    },
    now: () => 1,
    bridgeVersion: "4.0.0",
    forwardToCodex: () => {},
    account: {},
  };
  const handler = createTerminalHandler(terminal);
  const request = (method: string, params: Record<string, unknown> = {}): BridgeRpcRequest => ({
    id: "req_1",
    method,
    params,
    raw: JSON.stringify({ id: "req_1", method, params }),
  });

  expect(handler(request("git/status"), context as never)).toBe(false);
  handler(request("terminal/start"), context as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(JSON.parse(sent[0] ?? "{}").result.running).toBe(true);

  handler(request("terminal/write", { data: "echo hi\n" }), context as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(JSON.parse(sent[1] ?? "{}").result.written).toBe(8);
  expect(shell.written[0]).toBe("echo hi\n");

  handler(request("terminal/write", {}), context as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(JSON.parse(sent[2] ?? "{}").error.data.errorCode).toBe("missing_terminal_data");

  expect(createTerminalHandler(undefined)(request("terminal/start"), context as never)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(JSON.parse(sent[3] ?? "{}").error.data.errorCode).toBe("desktop_unavailable");
});
