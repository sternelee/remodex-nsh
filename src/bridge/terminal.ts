// A real terminal on the Mac: the phone's Terminal view is a PTY-less pipe into a shell
// (`/bin/zsh -i`) that the bridge owns, with output streamed back as notifications.

import type { JsonObject, JsonValue } from "../core/json";
import { asTrimmedString } from "../core/json";
import type { BridgeHandler, BridgeHandlerContext, BridgeRpcRequest } from "./router";
import { buildErrorResponse } from "./router";

export const TERMINAL_METHODS = ["terminal/start", "terminal/write", "terminal/stop", "terminal/status"] as const;
export const TERMINAL_OUTPUT_METHOD = "remodex/terminal/output";
export const TERMINAL_MAX_BUFFER = 200_000;

export interface TerminalProcess {
  write(text: string): void;
  kill(): void;
  onStdout(handler: (chunk: string) => void): void;
  onStderr(handler: (chunk: string) => void): void;
  onExit(handler: (result: { code?: number | null; signal?: string | null }) => void): void;
}

export type TerminalSpawn = (
  command: string,
  args: string[],
  options: { cwd?: string },
) => TerminalProcess;

export interface TerminalOperationsOptions {
  spawn: TerminalSpawn;
  command?: string;
  args?: string[];
  cwd?: string;
  /** Where output goes: the bridge turns this into a `remodex/terminal/output` notification. */
  onOutput?: (chunk: string) => void;
  maxBuffer?: number;
}

export interface TerminalOperations {
  start(): { running: boolean; shell: string };
  write(data: string): void;
  stop(): void;
  status(): { running: boolean; bufferedChars: number; shell: string };
  buffer(): string;
}

export function createTerminalOperations(options: TerminalOperationsOptions): TerminalOperations {
  const command = options.command ?? "/bin/zsh";
  const args = options.args ?? ["-i"];
  const maxBuffer = options.maxBuffer ?? TERMINAL_MAX_BUFFER;
  let child: TerminalProcess | null = null;
  let buffered = "";

  function record(chunk: string): void {
    buffered += chunk;
    if (buffered.length > maxBuffer) buffered = buffered.slice(buffered.length - maxBuffer);
    options.onOutput?.(chunk);
  }

  function start(): { running: boolean; shell: string } {
    if (child) return { running: true, shell: command };
    const spawned = options.spawn(command, args, options.cwd ? { cwd: options.cwd } : {});
    child = spawned;
    spawned.onStdout(record);
    spawned.onStderr(record);
    spawned.onExit((result) => {
      if (child === spawned) child = null;
      record(`\n[shell exited${typeof result.code === "number" ? ` with ${result.code}` : ""}]\n`);
    });
    return { running: true, shell: command };
  }

  return {
    start,
    write(data: string): void {
      if (!child) {
        throw Object.assign(new Error("The terminal is not running. Start it first."), {
          errorCode: "terminal_not_running",
        });
      }
      child.write(data);
    },
    stop(): void {
      if (!child) return;
      child.kill();
      child = null;
    },
    status(): { running: boolean; bufferedChars: number; shell: string } {
      return { running: Boolean(child), bufferedChars: buffered.length, shell: command };
    },
    buffer(): string {
      return buffered;
    },
  };
}

export function createTerminalHandler(terminal: TerminalOperations | undefined): BridgeHandler {
  return (request: BridgeRpcRequest, context: BridgeHandlerContext): boolean => {
    const method = asTrimmedString(request.method);
    if (!(TERMINAL_METHODS as readonly string[]).includes(method)) return false;
    const params = (request.params ?? {}) as JsonObject;

    const work = (async (): Promise<JsonValue> => {
      if (!terminal) {
        throw Object.assign(new Error("The terminal needs the Mac runtime."), {
          errorCode: "desktop_unavailable",
        });
      }
      switch (method) {
      case "terminal/start":
        return terminal.start();
      case "terminal/write": {
        const data = typeof params.data === "string" ? params.data : "";
        if (!data) {
          throw Object.assign(new Error("terminal/write needs data."), { errorCode: "missing_terminal_data" });
        }
        terminal.write(data);
        return { written: data.length };
      }
      case "terminal/stop":
        terminal.stop();
        return { running: false };
      default:
        return terminal.status();
      }
    })();

    work
      .then((result) => context.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result })))
      .catch((error: unknown) => {
        const code = (error as { errorCode?: string }).errorCode ?? "terminal_error";
        const message = error instanceof Error ? error.message : String(error);
        context.send(buildErrorResponse(request.id, { code: -32000, message, data: { errorCode: code } }));
      });
    context.track?.(work);
    return true;
  };
}
