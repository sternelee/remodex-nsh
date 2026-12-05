import { expect, test } from "nsh/test";
import {
  LAUNCH_AGENT_LABEL,
  buildLaunchAgentPlist,
  createLaunchAgentOperations,
  launchAgentPlistPath,
} from "../src/bridge/launch-agent";
import { parseRolloutHistory, appendNewMessages } from "../src/bridge/history";
import { createLiveMirror, threadIdFromRolloutPath } from "../src/bridge/live-mirror";

function memoryFiles(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial));
  return {
    files,
    writeFile: async (path: string, text: string) => {
      files.set(path, text);
    },
    readFile: async (path: string) => files.get(path) ?? "",
    removeFile: async (path: string) => {
      files.delete(path);
    },
    exists: async (path: string) => files.has(path),
    mkdir: async () => {},
  };
}

test("launch agent plist keeps the bridge running and escapes arguments", () => {
  const plist = buildLaunchAgentPlist({
    programPath: "/usr/local/bin/nsh",
    programArguments: ["run", "--target", "macos", "/Users/me/My App"],
    workingDirectory: "/Users/me/My App",
    environment: { REMODEX_RELAY: "wss://relay.example/<x>" },
    homeDir: "/Users/me",
  });
  expect(plist).toContain(`<string>${LAUNCH_AGENT_LABEL}</string>`);
  expect(plist).toContain("<string>/usr/local/bin/nsh</string>");
  expect(plist).toContain("My App");
  expect(plist).toContain("&lt;x&gt;");
  expect(plist).toContain("<key>KeepAlive</key>");
  expect(plist).toContain("/Users/me/Library/Logs/remodex.log");
});

test("launch agent install loads the plist and uninstall removes it", async () => {
  const calls: string[] = [];
  const files = memoryFiles();
  const ops = createLaunchAgentOperations({
    homeDir: "/Users/me",
    programPath: "/usr/local/bin/nsh",
    runner: {
      run: async (command: string, args: string[]) => {
        calls.push([command, ...args].join(" "));
        if (args[0] === "list") return { code: 0, stdout: `PID\tStatus\tLabel\n123\t0\t${LAUNCH_AGENT_LABEL}\n`, stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    },
    files,
  });

  const installed = await ops.install();
  expect(installed.installed).toBe(true);
  expect(installed.loaded).toBe(true);
  expect(calls.some((entry) => entry.includes("bootstrap gui/501"))).toBe(true);
  expect(files.files.get(launchAgentPlistPath("/Users/me")) ?? "").toContain("<key>Label</key>");

  const removed = await ops.uninstall();
  expect(removed.installed).toBe(false);
  expect(calls.some((entry) => entry.includes("bootout"))).toBe(true);
});

test("rollout history reads messages, reasoning and tool calls", () => {
  const text = [
    JSON.stringify({ timestamp: 1_700_000_000, payload: { type: "message", id: "m1", role: "user", content: [{ type: "input_text", text: "Fix the build" }] } }),
    JSON.stringify({ timestamp: 1_700_000_001, payload: { type: "reasoning", id: "r1", summary: [{ type: "summary_text", text: "Check the logs" }] } }),
    JSON.stringify({ payload: { type: "function_call", id: "f1", name: "shell", arguments: "{\"cmd\":\"make\"}" } }),
    "not json",
  ].join("\n");
  const parsed = parseRolloutHistory(text, { fallbackNow: 1 });
  expect(parsed.messages.length).toBe(3);
  expect(parsed.messages[0]?.kind).toBe("chat");
  expect(parsed.messages[0]?.role).toBe("user");
  expect(parsed.messages[1]?.kind).toBe("thinking");
  expect(parsed.messages[2]?.kind).toBe("toolActivity");
  expect(parsed.messages[2]?.text).toContain("make");
  expect(parsed.lastTimestamp).toBe(1_700_000_001_000);

  const known = new Set(parsed.messages.map((message) => message.id));
  expect(appendNewMessages(known, parsed.messages)).toEqual([]);
});

test("live mirror streams only unseen rollout messages to the phone", async () => {
  const rolloutPath = "/Users/me/.codex/sessions/2026/rollout-2026-01-01T00-00-00-thread_mirror.jsonl";
  let body = JSON.stringify({ payload: { type: "message", id: "m1", role: "user", content: [{ type: "input_text", text: "first" }] } });

  const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  const mirror = createLiveMirror({
    sessionsRoot: "/Users/me/.codex/sessions",
    fs: {
      listRolloutFiles: async () => [{ path: rolloutPath, mtimeMs: 10 }],
      readTail: async () => new TextEncoder().encode(body),
    },
    notify: (method, params) => notifications.push({ method, params: params as Record<string, unknown> }),
    now: () => 1,
    schedule: () => 0,
    cancel: () => {},
  });

  expect(await mirror.watch("thread_mirror")).toBe(true);
  await mirror.poll();
  expect(notifications.length).toBe(0);

  body = [
    JSON.stringify({ payload: { type: "message", id: "m1", role: "user", content: [{ type: "input_text", text: "first" }] } }),
    JSON.stringify({ payload: { type: "message", id: "m2", role: "assistant", content: [{ type: "output_text", text: "second" }] } }),
  ].join("\n");
  await mirror.poll();
  expect(notifications.length).toBe(1);
  expect(notifications[0]?.method).toBe("remodex/history/appended");
  expect(notifications[0]?.params.threadId).toBe("thread_mirror");
  expect(JSON.stringify(notifications[0]?.params)).toContain("second");

  await mirror.poll();
  expect(notifications.length).toBe(1);
  mirror.stop();
});

test("live mirror refuses threads without a rollout and reads rollout ids", async () => {
  const mirror = createLiveMirror({
    sessionsRoot: "/none",
    fs: { listRolloutFiles: async () => [], readTail: async () => new Uint8Array() },
    notify: () => {},
    schedule: () => 0,
  });
  expect(await mirror.watch("thread_missing")).toBe(false);
  expect(mirror.watching()).toEqual([]);
  expect(threadIdFromRolloutPath("/x/rollout-2026-01-01T00-00-00-abc12345.jsonl")).toBe("abc12345");
});
