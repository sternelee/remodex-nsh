/**
 * Pi's RPC mode is the Pi equivalent of Codex's app-server: one child process
 * per session, JSON-lines on stdin, JSON-lines events on stdout, and a
 * `{"type":"response"}` frame per request. This module owns that framing and
 * nothing else, so the translation layer in `src/bridge/pi.ts` stays testable
 * without a real `pi` binary.
 */
import {
  asObject,
  asTrimmedString,
  isJsonObject,
  type JsonObject,
  type JsonValue,
} from "../core/json";

/** Prefix that marks a Pi session id inside the Codex-shaped thread list. */
export const PI_THREAD_PREFIX = "pi:";
/** Pi refuses frames larger than this; a bigger line means the child went off the rails. */
export const PI_MAX_LINE_LENGTH = 4 * 1024 * 1024;
export const PI_REQUEST_TIMEOUT_MS = 60_000;

/** Error carrying the errorCode the bridge reports to the phone. */
export class PiError extends Error {
  readonly errorCode: string;
  readonly userMessage: string;

  constructor(errorCode: string, userMessage: string) {
    super(userMessage);
    this.name = "PiError";
    this.errorCode = errorCode;
    this.userMessage = userMessage;
  }
}

export interface PiLaunchPlan {
  command: string;
  args: string[];
  cwd: string;
}

export interface PiLaunchInput {
  /** Pi session id; `pi --session-id` creates the session when it is new. */
  sessionId?: string | null;
  cwd: string;
  model?: string | null;
  provider?: string | null;
  name?: string | null;
}

/** Builds the `pi --mode rpc` command line for one thread. */
export function createPiLaunchPlan(input: PiLaunchInput): PiLaunchPlan {
  const args = ["--mode", "rpc"];
  const sessionId = asTrimmedString(input.sessionId);
  if (sessionId) args.push("--session-id", sessionId);
  const name = asTrimmedString(input.name);
  if (name) args.push("--name", name);
  const model = asTrimmedString(input.model);
  if (model) args.push("--model", model);
  const provider = asTrimmedString(input.provider);
  if (provider) args.push("--provider", provider);
  return { command: "pi", args, cwd: input.cwd };
}

/** Human-readable launch description for the diagnostics sheet. */
export function describePiLaunch(plan: PiLaunchPlan): string {
  return [plan.command, ...plan.args].join(" ");
}

export interface PiProcessExit {
  code?: number | null;
  signal?: string | null;
  error?: string | null;
}

/** The slice of a spawned child the RPC client needs. */
export interface PiProcess {
  write(text: string): void;
  kill(): void;
  onStdout(handler: (chunk: string) => void): void;
  onStderr(handler: (chunk: string) => void): void;
  onExit(handler: (exit: PiProcessExit) => void): void;
}

export type PiSpawn = (plan: PiLaunchPlan) => PiProcess;

/**
 * Splits raw stdout into JSON lines. Pi delimits records with `\n` only, so
 * pretty-printed payloads survive and lone CRs are stripped.
 */
export function createPiLineReader(onLine: (line: string) => void): (chunk: string) => void {
  let buffer = "";
  return (chunk: string) => {
    if (!chunk) return;
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      // A line this long is not a Pi frame, so it is dropped rather than parsed.
      if (line.trim() && line.length <= PI_MAX_LINE_LENGTH) onLine(line);
      index = buffer.indexOf("\n");
    }
    // A line this long is not a Pi frame; drop it instead of growing forever.
    if (buffer.length > PI_MAX_LINE_LENGTH) buffer = "";
  };
}

export interface PiRpcClientOptions {
  plan: PiLaunchPlan;
  spawn: PiSpawn;
  now?: () => number;
  requestTimeoutMs?: number;
  onEvent?: (event: JsonObject) => void;
  onExit?: (reason: string, exit: PiProcessExit) => void;
  onDiagnostic?: (line: string) => void;
}

export interface PiRpcClient {
  readonly plan: PiLaunchPlan;
  alive(): boolean;
  request(command: string, params?: JsonObject, options?: { timeoutMs?: number }): Promise<JsonValue>;
  send(command: string, params?: JsonObject): void;
  onEvent(listener: (event: JsonObject) => void): void;
  onExit(listener: (reason: string, exit: PiProcessExit) => void): void;
  stop(reason?: string): void;
}

interface PendingRequest {
  command: string;
  resolve: (value: JsonValue) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

function exitReason(exit: PiProcessExit): string {
  const error = asTrimmedString(exit.error);
  if (error) return error;
  const signal = asTrimmedString(exit.signal);
  if (signal) return `pi exited on signal ${signal}`;
  const code = typeof exit.code === "number" ? exit.code : null;
  if (code === null) return "pi exited";
  return `pi exited with code ${code}`;
}

/** Dialogs block Pi until a client answers; the phone has no dialog UI yet. */
const PI_DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

/** Response error payload → PiError, keeping Pi's own message when it has one. */
function responseError(command: string, error: unknown): PiError {
  const record = asObject(error) ?? {};
  const message = asTrimmedString(record.message) || `pi rejected ${command}`;
  const code = asTrimmedString(record.code) || "pi_error";
  return new PiError(code, message);
}

/** Starts a Pi child and speaks its JSON-lines RPC. */
export function createPiRpcClient(options: PiRpcClientOptions): PiRpcClient {
  const timeoutMs = options.requestTimeoutMs ?? PI_REQUEST_TIMEOUT_MS;
  const pending = new Map<string, PendingRequest>();
  const eventListeners: ((event: JsonObject) => void)[] = [];
  const exitListeners: ((reason: string, exit: PiProcessExit) => void)[] = [];
  let nextId = 1;
  let closed = false;
  let closeReason = "";

  const child = options.spawn(options.plan);

  const failPending = (reason: string): void => {
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new PiError("pi_exited", reason));
    }
  };

  const handleFrame = (line: string): void => {
    let parsed: JsonValue | null = null;
    try {
      parsed = JSON.parse(line) as JsonValue;
    } catch {
      options.onDiagnostic?.(line);
      return;
    }
    if (!isJsonObject(parsed)) return;
    if (parsed.type === "response") {
      const id = asTrimmedString(parsed.id);
      const entry = id ? pending.get(id) : undefined;
      if (!entry) return;
      pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      if (parsed.success === false) {
        entry.reject(responseError(entry.command, parsed.error));
        return;
      }
      entry.resolve((parsed.data ?? null) as JsonValue);
      return;
    }
    if (parsed.type === "extension_ui_request") {
      // Dialogs block the agent until answered, so they are cancelled instead of
      // stalling a turn the phone has no way to fill in.
      const requestId = asTrimmedString(parsed.id);
      const dialog = PI_DIALOG_METHODS.has(asTrimmedString(parsed.method) ?? "");
      if (dialog) {
        options.onDiagnostic?.(`pi asked: ${asTrimmedString(parsed.title) ?? asTrimmedString(parsed.method) ?? "dialog"}`);
        if (requestId) {
          try {
            child.write(`${JSON.stringify({ type: "extension_ui_response", id: requestId, cancelled: true })}\n`);
          } catch {
            // A dead child needs no answer.
          }
        }
      }
      return;
    }
    if (!eventListeners.length) {
      options.onEvent?.(parsed);
      return;
    }
    for (const listener of eventListeners) listener(parsed);
  };

  const readStdout = createPiLineReader(handleFrame);
  child.onStdout((chunk) => readStdout(chunk));
  child.onStderr((chunk) => {
    for (const line of chunk.split("\n")) {
      const trimmed = line.replace(/\r$/, "");
      if (trimmed.trim()) options.onDiagnostic?.(trimmed);
    }
  });

  const settle = (exit: PiProcessExit): void => {
    if (closed) return;
    closed = true;
    closeReason = exitReason(exit);
    failPending(closeReason);
    options.onExit?.(closeReason, exit);
    for (const listener of exitListeners) listener(closeReason, exit);
  };

  child.onExit((exit) => settle(exit));

  const write = (frame: JsonObject): void => {
    if (closed) throw new PiError("pi_exited", closeReason || "pi is not running");
    child.write(`${JSON.stringify(frame)}\n`);
  };

  return {
    plan: options.plan,
    alive: () => !closed,
    send(command, params) {
      if (closed) return;
      write({ ...(params ?? {}), type: command });
    },
    request(command, params, requestOptions) {
      if (closed) {
        return Promise.reject(new PiError("pi_exited", closeReason || "pi is not running"));
      }
      const id = `req-${nextId}`;
      nextId += 1;
      const limit = requestOptions?.timeoutMs ?? timeoutMs;
      return new Promise<JsonValue>((resolve, reject) => {
        const entry: PendingRequest = { command, resolve, reject, timer: null };
        if (limit > 0) {
          entry.timer = setTimeout(() => {
            pending.delete(id);
            reject(new PiError("pi_timeout", `pi did not answer ${command} in ${limit}ms`));
          }, limit);
        }
        pending.set(id, entry);
        try {
          write({ ...(params ?? {}), type: command, id });
        } catch (error) {
          pending.delete(id);
          if (entry.timer) clearTimeout(entry.timer);
          reject(error instanceof Error ? error : new PiError("pi_exited", String(error)));
        }
      });
    },
    onEvent(listener) {
      eventListeners.push(listener);
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    stop(reason = "pi stopped by the bridge") {
      if (closed) return;
      try {
        child.kill();
      } catch {
        // A dead child is already the outcome we wanted.
      }
      settle({ code: null, signal: "SIGTERM", error: reason });
    },
  };
}
