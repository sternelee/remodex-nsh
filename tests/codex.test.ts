// Tests for the Codex app-server transport, JSON-RPC peer and typed client.

import { test, expect } from "nsh/test";
import {
  appendOutputBuffer,
  createCodexLaunchPlans,
  createSpawnTransport,
  extractMissingEnvironmentVariable,
  formatCodexLaunchFailure,
  isIgnorableStdinShutdownError,
  type CodexProcess,
  type LaunchPlan,
} from "../src/codex/transport";
import {
  buildErrorEnvelope,
  buildRequestEnvelope,
  buildResultEnvelope,
  createRpcPeer,
  parseRpcError,
  RpcRequestError,
} from "../src/codex/rpc";
import { createAppServerClient } from "../src/codex/app-server";

interface FakeProcess extends CodexProcess {
  writes: string[];
  emitStdout(line: string): void;
  emitStderr(chunk: string): void;
  exit(code: number | null, signal?: string | null): void;
  killed: boolean;
}

function createFakeProcess(): FakeProcess {
  let stdoutHandler: ((line: string) => void) | null = null;
  let stderrHandler: ((chunk: string) => void) | null = null;
  let exitHandler: ((result: { code: number | null; signal?: string | null }) => void) | null = null;
  const process: FakeProcess = {
    writes: [],
    killed: false,
    write(text) {
      process.writes.push(text);
    },
    kill() {
      process.killed = true;
    },
    onStdout(handler) {
      stdoutHandler = handler;
    },
    onStderr(handler) {
      stderrHandler = handler;
    },
    onExit(handler) {
      exitHandler = handler;
    },
    emitStdout(line) {
      stdoutHandler?.(line);
    },
    emitStderr(chunk) {
      stderrHandler?.(chunk);
    },
    exit(code, signal) {
      exitHandler?.({ code, signal: signal ?? null });
    },
  };
  return process;
}

function createFakeTransport() {
  const state = {
    sent: [] as string[],
    messageHandler: null as ((line: string) => void) | null,
    errorHandler: null as ((error: Error) => void) | null,
    startedHandler: null as (() => void) | null,
    closeHandler: null as ((code: number | null, signal: string | null) => void) | null,
    shutdownCalled: false,
  };
  const transport = {
    mode: "spawn" as const,
    describe: () => "`codex app-server`",
    send(message: string) {
      state.sent.push(message);
    },
    onMessage(handler: (line: string) => void) {
      state.messageHandler = handler;
    },
    onError(handler: (error: Error) => void) {
      state.errorHandler = handler;
    },
    onStarted(handler: () => void) {
      state.startedHandler = handler;
    },
    onClose(handler: (code: number | null, signal: string | null) => void) {
      state.closeHandler = handler;
    },
    isRunning: () => true,
    shutdown() {
      state.shutdownCalled = true;
    },
  };
  return { transport, state };
}

test("launch plans prefer the shell command and append the bundled binary", () => {
  const plans = createCodexLaunchPlans({
    platform: "macos",
    homeDir: "/Users/example",
    exists: (path) => path === "/Applications/Codex.app/Contents/Resources/codex",
  });
  expect(plans.length).toBe(2);
  expect(plans[0].command).toBe("codex");
  expect(plans[0].args).toEqual(["app-server", "-c", "thread_unload_delay_secs=1"]);
  expect(plans[1].command).toBe("/Applications/Codex.app/Contents/Resources/codex");
});

test("launch plans use cmd.exe on Windows", () => {
  const plans = createCodexLaunchPlans({ platform: "windows" });
  expect(plans.length).toBe(1);
  expect(plans[0].command).toBe("cmd.exe");
  expect(plans[0].args[0]).toBe("/d");
  expect(plans[0].args[2]).toContain("codex app-server");
});

test("launch failure explains missing env vars and login", () => {
  expect(extractMissingEnvironmentVariable("Missing environment variable: OPENAI_API_KEY")).toBe("OPENAI_API_KEY");
  const message = formatCodexLaunchFailure({
    description: "`codex app-server`",
    reason: "Missing environment variable: OPENAI_API_KEY",
  });
  expect(message).toContain("OPENAI_API_KEY");
  expect(
    formatCodexLaunchFailure({ description: "`codex app-server`", reason: "exit code 1", stderrTail: "not logged in" }),
  ).toContain("codex login");
});

test("stdout buffering keeps a bounded tail", () => {
  expect(appendOutputBuffer("abcdef", "gh", 5)).toBe("defgh");
  expect(appendOutputBuffer("", "x", 5)).toBe("x");
  expect(isIgnorableStdinShutdownError(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))).toBe(true);
  expect(isIgnorableStdinShutdownError(new Error("boom"))).toBe(false);
});

test("spawn transport falls back to the bundled binary when the first launch fails", () => {
  const spawned: FakeProcess[] = [];
  const plans: LaunchPlan[] = [
    { command: "codex", args: [], description: "`codex app-server`" },
    { command: "/opt/codex", args: [], description: "`/opt/codex app-server`" },
  ];
  let first = true;
  const errors: Error[] = [];
  const transport = createSpawnTransport({
    plans,
    spawn(plan) {
      if (first) {
        first = false;
        throw new Error("ENOENT");
      }
      const child = createFakeProcess();
      spawned.push(child);
      return child;
    },
  });
  transport.onError((error) => errors.push(error));
  expect(transport.describe()).toBe("`/opt/codex app-server`");
  expect(transport.isRunning()).toBe(true);
  expect(spawned.length).toBe(1);
});

test("spawn transport frames lines and reports exit codes", () => {
  const child = createFakeProcess();
  const lines: string[] = [];
  const errors: Error[] = [];
  const closes: Array<number | null> = [];
  const transport = createSpawnTransport({ plans: [{ command: "codex", args: [], description: "`codex`" }], spawn: () => child });
  transport.onMessage((line) => lines.push(line));
  transport.onError((error) => errors.push(error));
  transport.onClose((code) => closes.push(code));
  transport.send("{\"id\":1}");
  expect(child.writes).toEqual(["{\"id\":1}\n"]);
  child.emitStdout("  {\"id\":1}  ");
  child.emitStdout("   ");
  expect(lines).toEqual(["{\"id\":1}"]);
  child.emitStderr("boom");
  child.exit(2);
  expect(errors.length).toBe(1);
  expect(errors[0].message).toContain("exit code 2");
  expect(errors[0].message).toContain("boom");
  expect(closes.length).toBe(0);
  const second = createFakeProcess();
  const quiet = createSpawnTransport({ plans: [{ command: "codex", args: [], description: "`codex`" }], spawn: () => second });
  quiet.onClose((code, signal) => closes.push(code));
  quiet.shutdown();
  second.exit(0, "SIGTERM");
  expect(closes).toEqual([0]);
});

test("json-rpc envelopes round-trip ids and errors", async () => {
  const sent: string[] = [];
  const peer = createRpcPeer({ send: (message) => sent.push(message) });
  const notifications: string[] = [];
  peer.onNotification((envelope) => notifications.push(String(envelope.method)));
  const requestPromise = peer.request("thread/list", { limit: 5 });
  const request = JSON.parse(sent[0]);
  expect(request.method).toBe("thread/list");
  expect(request.params).toEqual({ limit: 5 });
  expect(String(request.id).startsWith("bridge-managed-")).toBe(true);
  expect(peer.pendingCount()).toBe(1);
  peer.handleIncoming(JSON.stringify(buildResultEnvelope(request.id, { threads: [] })));
  expect(await requestPromise).toEqual({ threads: [] });
  expect(peer.pendingCount()).toBe(0);
  peer.handleIncoming(JSON.stringify({ jsonrpc: "2.0", method: "thread/started", params: {} }));
  expect(notifications).toEqual(["thread/started"]);
  expect(peer.handleIncoming("not json")).toBe(false);
  const failing = peer.request("turn/start", {});
  peer.handleIncoming(JSON.stringify(buildErrorEnvelope(
    JSON.parse(sent[1]).id,
    -32000,
    "nope",
    { errorCode: "thread_not_found" },
  )));
  expect(failing.then).toBeDefined();
  try {
    await failing;
  } catch (error) {
    expect(error instanceof RpcRequestError).toBe(true);
    expect((error as RpcRequestError).message).toBe("nope");
    expect((error as RpcRequestError).code).toBe(-32000);
  }
});

test("json-rpc peer times out and rejects outstanding requests", async () => {
  const timers: Array<() => void> = [];
  const peer = createRpcPeer({
    send: () => {},
    setTimeout: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    clearTimeout: () => {},
  });
  const timedOut = peer.request("thread/read", {});
  timers[0]?.();
  try {
    await timedOut;
    expect("unreachable").toBe("timed out");
  } catch (error) {
    expect((error as Error).message).toContain("timed out");
  }
  expect(parseRpcError(null).code).toBe(-32000);
  const pending = peer.request("thread/list", {});
  peer.rejectAll(new Error("closed"));
  try {
    await pending;
  } catch (error) {
    expect((error as Error).message).toBe("closed");
  }
});

test("request envelopes omit params when undefined", () => {
  expect(buildRequestEnvelope(1, "thread/list")).toEqual({ jsonrpc: "2.0", id: 1, method: "thread/list" });
});

test("app-server client initializes, forwards ids, and answers Codex requests", async () => {
  const { transport, state } = createFakeTransport();
  const notifications: string[] = [];
  const serverRequests: string[] = [];
  const client = createAppServerClient({
    transport,
    initialize: true,
    clientVersion: "9.9.9",
    onNotification: (envelope) => notifications.push(String(envelope.method)),
    onServerRequest: (envelope) => serverRequests.push(String(envelope.id)),
  });
  const readyPromise = client.ready();
  expect(state.sent.length).toBe(0);
  state.startedHandler?.();
  expect(state.sent.length).toBe(1);
  const initializeEnvelope = JSON.parse(state.sent[0]);
  expect(initializeEnvelope.method).toBe("initialize");
  expect(initializeEnvelope.params.clientInfo).toEqual({ name: "remodex", version: "9.9.9" });
  state.messageHandler?.(JSON.stringify({ jsonrpc: "2.0", id: initializeEnvelope.id, result: { ok: true } }));
  await readyPromise;
  expect(state.sent.length).toBe(2);
  expect(JSON.parse(state.sent[1]).method).toBe("initialized");

  const forwarded = client.forward({ id: 42, method: "thread/list", params: { limit: 1 } });
  await Promise.resolve();
  const forwardedEnvelope = JSON.parse(state.sent[2]);
  expect(forwardedEnvelope.id).toBe(42);
  state.messageHandler?.(JSON.stringify({ jsonrpc: "2.0", id: 42, result: { threads: [{ id: "t1", title: "Hi", cwd: "/tmp" }] } }));
  const forwardedResult = await forwarded;
  expect(forwardedResult).toEqual({ threads: [{ id: "t1", title: "Hi", cwd: "/tmp" }] });

  const threadsPromise = client.listThreads({ limit: 1 });
  await Promise.resolve();
  await Promise.resolve();
  const listEnvelope = JSON.parse(state.sent[state.sent.length - 1]);
  expect(listEnvelope.method).toBe("thread/list");
  state.messageHandler?.(JSON.stringify({
    jsonrpc: "2.0",
    id: listEnvelope.id,
    result: { threads: [{ id: "t1", title: "Hi", cwd: "/tmp" }] },
  }));
  const threads = await threadsPromise;
  expect(threads.length).toBe(1);
  expect(threads[0].id).toBe("t1");

  state.messageHandler?.(JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: {} }));
  state.messageHandler?.(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "item/tool/requestUserInput", params: {} }));
  expect(notifications).toEqual(["turn/started"]);
  expect(serverRequests).toEqual(["7"]);

  client.respond(7, { answers: [] });
  expect(JSON.parse(state.sent[state.sent.length - 1]).result).toEqual({ answers: [] });
  client.respondError(7, "nope");
  expect(JSON.parse(state.sent[state.sent.length - 1]).error.message).toBe("nope");

  client.shutdown();
  expect(state.shutdownCalled).toBe(true);
});
