// Pi's bridge runtime: model ids, the thread store, event translation and the
// handler's claim rules (Pi only answers for `pi:` threads).
import { expect, test } from "nsh/test";
import type { JsonObject, JsonValue } from "../src/core/json";
import {
  PI_MODELS_METHOD,
  PI_THREAD_STORE_FILE,
  buildPiTurns,
  createMemoryPiThreadStore,
  createPiHandler,
  createPiRuntime,
  createPiThreadStore,
  createPiTranslator,
  decodePiModels,
  describePiTool,
  isPiThreadId,
  normalizePiThinkingLevel,
  parsePiModelId,
  piModelId,
  piSessionIdForThread,
  toolResultText,
  type PiRuntime,
} from "../src/bridge/pi";
import type { PiProcess, PiProcessExit, PiSpawn } from "../src/bridge/pi-rpc";

test("model ids round-trip through the pi/ prefix", () => {
  expect(piModelId("anthropic", "claude-sonnet-4-5")).toBe("pi/anthropic/claude-sonnet-4-5");
  expect(parsePiModelId("pi/anthropic/claude-sonnet-4-5")).toEqual({
    provider: "anthropic",
    modelId: "claude-sonnet-4-5",
  });
  expect(parsePiModelId("pi/gpt-5.1-codex")).toBe(null);
  expect(parsePiModelId("claude-sonnet-4-5")).toBe(null);
  expect(isPiThreadId("pi:abc")).toBe(true);
  expect(isPiThreadId("abc")).toBe(false);
  expect(piSessionIdForThread("pi:abc")).toBe("abc");
});

test("thinking levels accept Pi's names and map stray values to null", () => {
  expect(normalizePiThinkingLevel("HIGH")).toBe("high");
  expect(normalizePiThinkingLevel(" minimal ")).toBe("minimal");
  expect(normalizePiThinkingLevel("max")).toBe("max");
  expect(normalizePiThinkingLevel("turbo")).toBe(null);
  expect(normalizePiThinkingLevel(undefined)).toBe(null);
});

test("the model catalog decodes provider, id and context window", () => {
  const models = decodePiModels({
    models: [
      { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", contextWindow: 200000, reasoning: true },
      { provider: "openai", id: "gpt-5.1-codex" },
      { id: "ignored-without-provider" },
    ],
  });
  expect(models.map((model) => model.id)).toEqual(["pi/anthropic/claude-sonnet-4-5", "pi/openai/gpt-5.1-codex"]);
  expect(models[0]).toMatchObject({ name: "Claude Sonnet 4.5", contextWindow: 200000, reasoning: true });
});

test("the thread store persists rows and keeps the newest 100", async () => {
  let clock = 1000;
  let saved = "";
  const store = createPiThreadStore({
    path: `/data/${PI_THREAD_STORE_FILE}`,
    read: async () => saved || null,
    write: async (_path, text) => {
      saved = text;
    },
    now: () => (clock += 1),
  });
  for (let index = 0; index < 105; index += 1) {
    const stamp = clock += 1;
    await store.upsert({
      id: `pi:t${index}`,
      sessionId: `t${index}`,
      cwd: "/repo",
      title: `Task ${index}`,
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
      model: "pi/anthropic/claude-sonnet-4-5",
      thinkingLevel: "",
      createdAt: stamp,
      updatedAt: stamp,
    });
  }
  const rows = await store.list();
  expect(rows.length).toBe(105);
  expect(rows[0].id).toBe("pi:t104");
  // Only the newest 100 are written to disk.
  expect((JSON.parse(saved) as { threads: unknown[] }).threads.length).toBe(100);
  const reread = createPiThreadStore({
    path: "/data/x.json",
    read: async () => saved,
    write: async () => {},
    now: () => 1,
  });
  expect((await reread.get("pi:t104"))?.title).toBe("Task 104");
  expect(await reread.get("pi:t0")).toBe(null);
});

test("the in-memory store answers the same way", async () => {
  const store = createMemoryPiThreadStore(() => 5);
  await store.upsert({
    id: "pi:one",
    sessionId: "one",
    cwd: "/repo",
    title: "First",
    provider: "openai",
    modelId: "gpt-5.1-codex",
    model: "pi/openai/gpt-5.1-codex",
    thinkingLevel: "high",
    createdAt: 1,
    updatedAt: 1,
  });
  expect((await store.list()).map((row) => row.title)).toEqual(["First"]);
  expect((await store.get("pi:one"))?.thinkingLevel).toBe("high");
  await store.touch("pi:one", { title: "Renamed" });
  expect((await store.get("pi:one"))?.title).toBe("Renamed");
});

function translated(events: JsonObject[]): JsonObject[] {
  const seen: JsonObject[] = [];
  const translator = createPiTranslator({
    threadId: "pi:abc",
    notify: (method, params) => {
      // The turn's own open/close status is asserted separately.
      if (method !== "thread/status/changed") seen.push({ method, ...params });
    },
    now: () => 42,
  });
  translator.beginTurn("pi:abc-turn-1");
  for (const event of events) translator.handleEvent(event);
  return seen;
}

/** Pi nests streaming content inside `message_update.assistantMessageEvent`. */
function stream(type: string, extra: JsonObject = {}): JsonObject {
  return { type: "message_update", assistantMessageEvent: { type, ...extra } };
}

test("text and thinking deltas become phone items", () => {
  const seen = translated([
    stream("text_start", { contentIndex: 0 }),
    stream("text_delta", { contentIndex: 0, delta: "Hel" }),
    stream("text_delta", { contentIndex: 0, delta: "lo" }),
    stream("text_end", { contentIndex: 0, content: "Hello" }),
    stream("thinking_start", { contentIndex: 0 }),
    stream("thinking_delta", { contentIndex: 0, delta: "hm" }),
    stream("thinking_end", { contentIndex: 0, content: "hm" }),
  ]);
  const methods = seen.map((entry) => entry.method);
  expect(methods).toEqual([
    "item/started",
    "item/agentMessage/delta",
    "item/agentMessage/delta",
    "item/completed",
    "item/started",
    "item/reasoning/textDelta",
    "item/completed",
  ]);
  expect(seen[0].item).toMatchObject({ id: "pi:abc-turn-1-t0", type: "agentMessage" });
  expect(seen[3].item).toMatchObject({ text: "Hello" });
  expect(seen[6].item).toMatchObject({ id: "pi:abc-turn-1-r0", type: "reasoning", text: "hm" });
});

test("tools are described by name and completed with their output", () => {
  expect(describePiTool("bash", { command: "nsh test" })).toMatchObject({ type: "commandExecution", command: "nsh test" });
  expect(describePiTool("edit", { path: "src/a.ts" })).toMatchObject({ type: "fileChange", path: "src/a.ts" });
  expect(describePiTool("web_search", { query: "x" })).toMatchObject({ type: "toolCall" });
  const seen = translated([
    { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } },
    {
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "a.ts\nb.ts" }] },
      isError: false,
    },
  ]);
  expect(seen[0]).toMatchObject({ method: "item/started", item: { id: "pi:abc-turn-1-toolc1", type: "commandExecution", command: "ls" } });
  expect(seen[1]).toMatchObject({ method: "item/commandExecution/outputDelta", itemId: "pi:abc-turn-1-toolc1" });
  expect(seen[2]).toMatchObject({ method: "item/completed", item: { command: "ls", type: "commandExecution" } });
});

test("turn_end reports usage and agent_settled closes the turn", () => {
  const seen = translated([
    { type: "turn_end", message: { usage: { input: 10, output: 4, total: 14 } } },
    { type: "agent_end", willRetry: false },
    { type: "agent_settled" },
  ]);
  expect(seen[0].method).toBe("thread/tokenUsage/updated");
  expect(seen[0].usage).toMatchObject({ inputTokens: 10, outputTokens: 4, totalTokens: 14 });
  // Only settlement closes the turn: a retry or follow-up can still follow.
  expect(seen.filter((entry) => entry.method === "turn/completed").length).toBe(1);
  expect(seen[1]).toMatchObject({ method: "turn/completed", turn: { id: "pi:abc-turn-1" } });
});

test("an aborted turn keeps late events from opening a phantom turn", () => {
  const seen: JsonObject[] = [];
  const translator = createPiTranslator({
    threadId: "pi:abc",
    notify: (method, params) => seen.push({ method, ...params }),
    now: () => 1,
  });
  translator.beginTurn();
  translator.handleEvent(stream("text_start", { contentIndex: 0 }));
  translator.finishTurn("aborted");
  translator.handleEvent(stream("text_start", { contentIndex: 1 }));
  const methods = seen.map((entry) => entry.method);
  expect(methods.filter((method) => method === "item/started").length).toBe(1);
  expect(methods).toContain("turn/completed");
});

test("tool results fold back into their item and keep the command", () => {
  expect(toolResultText({ content: [{ type: "text", text: "ok" }, { type: "text", text: "go" }] })).toBe("ok\n\ngo");
  const turns = buildPiTurns({
    messages: [
      { role: "user", content: [{ type: "text", text: "run the tests" }], timestamp: 1000 },
      {
        role: "assistant",
        content: [
          { type: "text", text: "On it" },
          { type: "toolCall", id: "c1", name: "bash", arguments: { command: "nsh test" } },
        ],
        timestamp: 2000,
      },
      {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        content: [{ type: "text", text: "10 passed" }],
        isError: false,
        timestamp: 3000,
      },
    ],
  });
  expect(turns.length).toBe(1);
  const items = turns[0].items as JsonObject[];
  const command = items.find((item) => item.type === "commandExecution");
  expect(command).toMatchObject({ command: "nsh test", output: "10 passed" });
  expect(items.some((item) => item.type === "agentMessage" && item.text === "On it")).toBe(true);
});

function runtimeStub(overrides: Partial<PiRuntime> = {}): PiRuntime {
  const rows = [
    {
      id: "pi:live",
      title: "Pi task",
      name: "Pi task",
      preview: "/repo",
      cwd: "/repo",
      createdAt: 1000,
      updatedAt: 5000,
      status: { type: "idle" },
      source: "pi",
      runtimeProvider: "pi",
    },
  ];
  const base: PiRuntime = {
    listModels: async () => [
      {
        id: "pi/anthropic/claude-sonnet-4-5",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        name: "Claude",
        reasoning: true,
        contextWindow: 200000,
      },
    ],
    listThreads: async () => rows,
    startThread: async () => ({ thread: { id: "pi:new" } }),
    readThread: async (id) => ({ thread: { id, turns: [] } }),
    startTurn: async (_id, input) => ({ turn: { id: "pi:new-turn-1" }, echo: input.text }),
    steer: async () => ({ ok: true }),
    interrupt: async () => ({ ok: true }),
    compact: async () => ({ ok: true }),
    rename: async (id, name) => ({ thread: { id, name } }),
    health: async () => ({ ok: true, sessions: 1 }),
    shutdown: async () => {},
    ...overrides,
  };
  return base;
}

interface Sent {
  sent: string[];
}

/** The handler reads `raw` for forwarding, so every test request carries one. */
function request(method: string, params?: JsonObject, id?: number) {
  return { id, method, params, raw: JSON.stringify({ id, method, params }) };
}

function context(sink: Sent, codexRequest?: (method: string, params?: JsonObject) => Promise<JsonValue>) {
  return {
    send: (message: string) => {
      sink.sent.push(message);
      return true;
    },
    track: () => {},
    ...(codexRequest ? { codexRequest } : {}),
  } as unknown as Parameters<ReturnType<typeof createPiHandler>>[1];
}

test("the handler claims Pi's methods and leaves Codex alone", async () => {
  const handler = createPiHandler(runtimeStub());
  const sink: Sent = { sent: [] };
  const ctx = context(sink);
  expect(handler(request("get_state"), ctx)).toBe(false);
  expect(handler(request("thread/start", { cwd: "/repo" }), ctx)).toBe(false);
  expect(handler(request("thread/start", { cwd: "/repo", runtimeProvider: "pi" }, 1), ctx)).toBe(true);
  expect(handler(request("turn/start", { threadId: "codex-1" }), ctx)).toBe(false);
  expect(handler(request("turn/start", { threadId: "pi:live" }, 2), ctx)).toBe(true);
  expect(handler(request(PI_MODELS_METHOD, undefined, 3), ctx)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const replies = sink.sent.map((message) => JSON.parse(message) as JsonObject);
  expect(replies.every((reply) => reply.result !== undefined)).toBe(true);
  expect(replies.some((reply) => (reply.result as JsonObject).thread)).toBe(true);
});

test("thread/list merges Pi rows ahead of Codex rows by recency", async () => {
  // No options.codexRequest: the context's own helper is what the bridge supplies.
  const handler = createPiHandler(runtimeStub());
  const sink: Sent = { sent: [] };
  const codexRequest = async (method: string): Promise<JsonValue> => {
    expect(method).toBe("thread/list");
    return {
      data: [
        { id: "codex-old", title: "Old Codex", updatedAt: 1000 },
        { id: "codex-new", title: "New Codex", updatedAt: 9000 },
      ],
    } as JsonValue;
  };
  handler(request("thread/list", {}, 1), context(sink, codexRequest));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const reply = JSON.parse(sink.sent[0]) as JsonObject;
  const data = reply.result as JsonObject;
  expect((data.data as JsonObject[]).map((row) => row.id)).toEqual(["codex-new", "pi:live", "codex-old"]);
});

test("a failing turn answers with an error frame, not a crash", async () => {
  const handler = createPiHandler(
    runtimeStub({
      startTurn: async () => {
        throw new Error("pi is not running");
      },
    })
  );
  const sink: Sent = { sent: [] };
  handler(request("turn/start", { threadId: "pi:live", input: [{ type: "text", text: "hi" }] }, 9), context(sink));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const reply = JSON.parse(sink.sent[0]) as JsonValue;
  expect(reply).toMatchObject({ id: 9, error: { message: "pi is not running" } });
});

test("listModels probes a throwaway child when no Pi task exists yet", async () => {
  let onStdout: (chunk: string) => void = () => {};
  const written: string[] = [];
  let killed = false;
  let launchedCwd = "";
  const process: PiProcess = {
    write: (chunk) => void written.push(chunk),
    kill: () => {
      killed = true;
    },
    onStdout: (handler) => {
      onStdout = handler;
    },
    onStderr: () => {},
    onExit: (_handler: (exit: PiProcessExit) => void) => {},
  };
  const spawn: PiSpawn = (plan) => {
    launchedCwd = plan.cwd;
    return process;
  };
  const runtime = createPiRuntime({
    spawn,
    store: createMemoryPiThreadStore(() => 1),
    now: () => 1,
    notify: () => {},
    defaultCwd: () => "/home/me",
  });

  const pending = runtime.listModels();
  await Promise.resolve();
  const frame = JSON.parse(written[0]) as { id: string; type: string };
  expect(frame.type).toBe("get_available_models");
  expect(launchedCwd).toBe("/home/me");
  onStdout(
    `${JSON.stringify({
      type: "response",
      id: frame.id,
      success: true,
      data: {
        models: [
          { id: "claude-sonnet-4-5", name: "Sonnet 4.5", provider: "anthropic", contextWindow: 200000 },
        ],
      },
    })}\n`
  );

  const models = await pending;
  expect(models.map((model) => model.id)).toEqual(["pi/anthropic/claude-sonnet-4-5"]);
  expect(killed).toBe(true);
});
