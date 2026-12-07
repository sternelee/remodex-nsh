// Pi's JSON-lines RPC: launch plan, frame splitting and request settling.
import { expect, test } from "nsh/test";
import {
  PI_MAX_LINE_LENGTH,
  PiError,
  createPiLaunchPlan,
  createPiLineReader,
  createPiRpcClient,
  describePiLaunch,
  type PiProcess,
  type PiProcessExit,
} from "../src/bridge/pi-rpc";

function fakeChild(): {
  process: PiProcess;
  written: string[];
  emit: (chunk: string) => void;
  exit: (exit: PiProcessExit) => void;
  killed: () => boolean;
} {
  let onStdout: (chunk: string) => void = () => {};
  let onStderr: (chunk: string) => void = () => {};
  let onExit: (exit: PiProcessExit) => void = () => {};
  const written: string[] = [];
  let killed = false;
  return {
    process: {
      write(chunk: string) {
        written.push(chunk);
      },
      kill() {
        killed = true;
      },
      onStdout(handler: (chunk: string) => void) {
        onStdout = handler;
      },
      onStderr(handler: (chunk: string) => void) {
        onStderr = handler;
      },
      onExit(handler: (exit: PiProcessExit) => void) {
        onExit = handler;
      },
    },
    written,
    emit: (chunk: string) => onStdout(chunk),
    exit: (exit: PiProcessExit) => onExit(exit),
    killed: () => killed,
  };
}

test("the launch plan asks for rpc mode with a resumable session id", () => {
  const plan = createPiLaunchPlan({
    sessionId: "pi-abc123",
    cwd: "/repo",
    model: "claude-sonnet-4-5",
    provider: "anthropic",
    name: "Fix the tests",
  });
  expect(plan.command).toBe("pi");
  expect(plan.cwd).toBe("/repo");
  expect(plan.args.slice(0, 4)).toEqual(["--mode", "rpc", "--session-id", "pi-abc123"]);
  expect(plan.args).toContain("--model");
  expect(plan.args[plan.args.indexOf("--model") + 1]).toBe("claude-sonnet-4-5");
  expect(plan.args[plan.args.indexOf("--provider") + 1]).toBe("anthropic");
  expect(describePiLaunch(plan)).toContain("claude-sonnet-4-5");
});

test("frames split on newlines, tolerate CRLF and skip blank lines", () => {
  const lines: string[] = [];
  const feed = createPiLineReader((line) => lines.push(line));
  feed('{"type":"a"}\n{"type"');
  feed(':"b"}\r\n');
  feed("\n");
  feed(`${"x".repeat(PI_MAX_LINE_LENGTH + 1)}\n`);
  feed('{"type":"c"}\n');
  expect(lines).toEqual(['{"type":"a"}', '{"type":"b"}', '{"type":"c"}']);
});

test("a request settles from the matching response frame", async () => {
  const child = fakeChild();
  const client = createPiRpcClient({ plan: createPiLaunchPlan({ sessionId: "s", cwd: "/repo" }), spawn: () => child.process });
  const pending = client.request("get_state");
  const written = JSON.parse(child.written[0]) as { id: string; type: string };
  expect(written.type).toBe("get_state");
  child.emit(`${JSON.stringify({ type: "response", id: written.id, success: true, data: { sessionId: "s" } })}\n`);
  await expect(pending).resolves.toEqual({ sessionId: "s" });
  client.stop();
  expect(child.killed()).toBe(true);
});

test("a failed response rejects with Pi's own code and message", async () => {
  const child = fakeChild();
  const client = createPiRpcClient({ plan: createPiLaunchPlan({ sessionId: "s", cwd: "/repo" }), spawn: () => child.process });
  const pending = client.request("prompt");
  const written = JSON.parse(child.written[0]) as { id: string };
  child.emit(
    `${JSON.stringify({ type: "response", id: written.id, success: false, error: { code: "busy", message: "already streaming" } })}\n`
  );
  await expect(pending).rejects.toMatchObject({ errorCode: "busy", userMessage: "already streaming" });
});

test("a timeout rejects and the child exiting fails everything still waiting", async () => {
  const child = fakeChild();
  const client = createPiRpcClient({
    plan: createPiLaunchPlan({ sessionId: "s", cwd: "/repo" }),
    spawn: () => child.process,
    requestTimeoutMs: 5,
  });
  await expect(client.request("get_state")).rejects.toMatchObject({ errorCode: "pi_timeout" });
  const slow = client.request("get_messages");
  child.exit({ code: 1 });
  await expect(slow).rejects.toMatchObject({ errorCode: "pi_exited" });
  expect(client.alive()).toBe(false);
});

test("dialogs are cancelled so a turn cannot stall, fire-and-forget is ignored", () => {
  const child = fakeChild();
  const diagnostics: string[] = [];
  const client = createPiRpcClient({
    plan: createPiLaunchPlan({ sessionId: "s", cwd: "/repo" }),
    spawn: () => child.process,
    onDiagnostic: (line) => diagnostics.push(line),
  });
  child.emit(
    `${JSON.stringify({ type: "extension_ui_request", id: "u1", method: "confirm", title: "Run rm -rf?" })}\n` +
      `${JSON.stringify({ type: "extension_ui_request", id: "u2", method: "setStatus", statusKey: "x" })}\n`
  );
  expect(diagnostics).toEqual(["pi asked: Run rm -rf?"]);
  const reply = JSON.parse(child.written[0]) as { type: string; id: string; cancelled: boolean };
  expect(reply).toEqual({ type: "extension_ui_response", id: "u1", cancelled: true });
  expect(child.written.length).toBe(1);
  client.stop();
});

test("events reach the listener and non-JSON lines go to diagnostics", () => {
  const child = fakeChild();
  const events: unknown[] = [];
  const diagnostics: string[] = [];
  const client = createPiRpcClient({
    plan: createPiLaunchPlan({ sessionId: "s", cwd: "/repo" }),
    spawn: () => child.process,
    onDiagnostic: (line) => diagnostics.push(line),
  });
  client.onEvent((event) => events.push(event));
  child.emit('not json\n{"type":"agent_start"}\n');
  expect(diagnostics).toEqual(["not json"]);
  expect(events).toEqual([{ type: "agent_start" }]);
  client.send("steer", { message: "wait" });
  const sent = JSON.parse(child.written[0]) as { type: string; message: string };
  expect(sent).toEqual({ type: "steer", message: "wait" });
});
