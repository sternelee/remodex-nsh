// Handing a thread to the desktop app: the bridge must let Codex release the
// rollout writer before the app opens it, and refuse phone mutations meanwhile.

import { expect, test } from "nsh/test";
import type { JsonObject, JsonValue } from "../src/core/json";
import {
  createDesktopHandoffController,
  isDesktopHandoffMutation,
} from "../src/bridge/handoff-guard";

function recorder(loaded: string[][] = []) {
  const calls: Array<{ method: string; params: JsonObject }> = [];
  let loadedIndex = 0;
  const request = async (method: string, params: JsonObject): Promise<JsonValue> => {
    calls.push({ method, params });
    if (method === "thread/loaded/list") {
      const current = loaded[Math.min(loadedIndex, loaded.length - 1)] ?? [];
      loadedIndex += 1;
      return { data: current };
    }
    if (method === "thread/read") {
      return { thread: { id: params.threadId, status: { type: "idle" } } };
    }
    return {};
  };
  return { calls, request };
}

test("the guard only blocks mutations, never reads", () => {
  expect(isDesktopHandoffMutation("turn/start")).toBe(true);
  expect(isDesktopHandoffMutation("turn/interrupt")).toBe(true);
  expect(isDesktopHandoffMutation("review/start")).toBe(true);
  expect(isDesktopHandoffMutation("thread/archive")).toBe(true);
  expect(isDesktopHandoffMutation("thread/name/set")).toBe(true);
  // Reads stay allowed so the phone keeps rendering the thread.
  expect(isDesktopHandoffMutation("thread/read")).toBe(false);
  expect(isDesktopHandoffMutation("thread/list")).toBe(false);
  expect(isDesktopHandoffMutation("thread/goal/get")).toBe(false);
  expect(isDesktopHandoffMutation("account/read")).toBe(false);
  expect(isDesktopHandoffMutation(null)).toBe(false);
});

test("handing off unsubscribes the thread and waits until Codex lets go", async () => {
  // Loaded, still loaded once, then released.
  const { calls, request } = recorder([["th-1"], ["th-1"], []]);
  let opened = 0;
  const controller = createDesktopHandoffController({
    request,
    openDesktop: async () => {
      opened += 1;
    },
    sleep: async () => undefined,
  });

  const result = await controller.continueOnDesktop("th-1");
  expect(opened).toBe(1);
  expect(result.success).toBe(true);
  expect(result.threadId).toBe("th-1");
  // The unsubscribe happened before the app opened.
  expect(calls.map((call) => call.method)).toEqual([
    "thread/loaded/list",
    "thread/read",
    "thread/unsubscribe",
    "thread/loaded/list",
    "thread/loaded/list",
  ]);
  expect(controller.isThreadHandoffInProgress("th-1")).toBe(false);
});

test("a thread Codex does not hold needs no unsubscribe", async () => {
  const { calls, request } = recorder([[]]);
  const controller = createDesktopHandoffController({ request, openDesktop: async () => undefined });
  await controller.continueOnDesktop("th-2");
  expect(calls.map((call) => call.method)).toEqual(["thread/loaded/list"]);
});

test("a running turn refuses the handoff, and a second handoff is refused", async () => {
  const calls: string[] = [];
  const loadedThreads = ["th-3"];
  const controller = createDesktopHandoffController({
    request: async (method, params): Promise<JsonValue> => {
      calls.push(method);
      if (method === "thread/loaded/list") return { data: loadedThreads };
      if (method === "thread/read") return { thread: { id: params.threadId, status: { type: "active" } } };
      return {};
    },
    openDesktop: async () => undefined,
  });
  let message = "";
  try {
    await controller.continueOnDesktop("th-3");
  } catch (error) {
    message = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(message).toBe("handoff_thread_busy");
  expect(calls).not.toContain("thread/unsubscribe");

  // While one handoff runs, another is refused immediately.
  let release: (() => void) | null = null;
  const slow = createDesktopHandoffController({
    request: async (method, params): Promise<JsonValue> => {
      if (method === "thread/loaded/list") return { data: [params.threadId] };
      if (method === "thread/read") return { thread: { id: params.threadId, status: { type: "idle" } } };
      return {};
    },
    openDesktop: () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    sleep: async () => undefined,
  });
  // The fake never reports the thread as released, so this handoff hits the
  // writer deadline; run it against a fake that releases immediately instead.
  const quick = createDesktopHandoffController({
    request: async (method, params): Promise<JsonValue> => {
      if (method === "thread/loaded/list") return { data: [] };
      void params;
      return {};
    },
    openDesktop: () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  });
  const running = quick.continueOnDesktop("th-4");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(quick.isThreadHandoffInProgress("th-4")).toBe(true);
  let second = "";
  try {
    await quick.continueOnDesktop("th-4");
  } catch (error) {
    second = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(second).toBe("handoff_in_progress");
  (release as unknown as () => void)();
  await running;
  expect(quick.isThreadHandoffInProgress("th-4")).toBe(false);
  void slow;
});

test("an unsupported thread/loaded/list asks for a Codex update", async () => {
  const controller = createDesktopHandoffController({
    request: async (): Promise<JsonValue> => {
      throw Object.assign(new Error("Method not found"), { code: -32601 });
    },
    openDesktop: async () => undefined,
  });
  let code = "";
  try {
    await controller.continueOnDesktop("th-5");
  } catch (error) {
    code = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(code).toBe("handoff_writer_release_unsupported");
});

test("a thread Codex never releases reports the writer failure", async () => {
  let ticks = 0;
  const stuck = ["th-6"];
  const controller = createDesktopHandoffController({
    request: async (method, params): Promise<JsonValue> => {
      if (method === "thread/loaded/list") return { data: stuck };
      if (method === "thread/read") return { thread: { id: params.threadId, status: { type: "idle" } } };
      return {};
    },
    openDesktop: async () => undefined,
    sleep: async () => undefined,
    // Still inside the window on the first reads, then past it.
    now: () => (ticks++ < 40 ? 1_000 : 10_000),
  });
  let code = "";
  try {
    await controller.continueOnDesktop("th-6");
  } catch (error) {
    code = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(code).toBe("handoff_writer_release_failed");
});

test("the router refuses phone mutations for a thread mid-handoff", async () => {
  const sent: string[] = [];
  const forwarded: string[] = [];
  const { createBridgeRouter } = await import("../src/bridge/router");
  const inHandoff = new Set(["th-7"]);
  const router = createBridgeRouter({
    send: (text) => {
      sent.push(text);
    },
    forwardToCodex: (raw) => {
      forwarded.push(raw);
    },
    account: { readStatus: async () => ({ status: "authenticated" }) },
    handoffGuard: { isThreadHandoffInProgress: (threadId) => inHandoff.has(threadId) },
  });

  // A mutation for the mid-handoff thread is refused, not forwarded.
  expect(
    router.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "turn/start", params: { threadId: "th-7" } }))
  ).toBe("handled");
  expect(forwarded.length).toBe(0);
  const refused = JSON.parse(sent[0] ?? "{}");
  expect(refused.error.data.errorCode).toBe("handoff_in_progress");
  expect(String(refused.error.message)).toContain("Desktop handoff");

  // Reads are forwarded, and so is anything for another thread.
  expect(
    router.handle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "thread/read", params: { threadId: "th-7" } }))
  ).toBe("forwarded");
  expect(
    router.handle(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "turn/start", params: { threadId: "th-8" } }))
  ).toBe("forwarded");
  expect(forwarded.length).toBe(2);
});
