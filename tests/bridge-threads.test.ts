import { expect, test } from "nsh/test";
import {
  createAccountActions,
  createThreadHandler,
  createThreadOperations,
} from "../src/bridge/threads";
import type { BridgeRpcRequest } from "../src/bridge/router";
import type { JsonObject, JsonValue } from "../src/core/json";

function recorder() {
  const calls: Array<{ method: string; params: JsonObject }> = [];
  const request = async (method: string, params: JsonObject): Promise<JsonValue> => {
    calls.push({ method, params });
    if (method === "thread/fork") return { thread: { id: "thread_new" } };
    if (method === "thread/generateTitle") return { title: "Fix the build" };
    if (method === "thread/name/set") return { threadId: params.threadId, name: params.name };
    if (method === "thread/turns/list") return { turns: [{ id: "turn_1" }], nextCursor: "cursor_2" };
    if (method === "thread/goal/get") return { goal: { objective: "ship it", status: "active" } };
    if (method === "account/login/start") return { loginId: "login_1", authUrl: "https://auth/secret" };
    return {};
  };
  return { calls, request };
}

test("thread archive, fork, title and turns map app-server results", async () => {
  const { calls, request } = recorder();
  const threads = createThreadOperations({ request });

  const archived = (await threads.archive("thread_1", true)) as { archived: boolean };
  expect(archived.archived).toBe(true);
  expect(calls[0]?.method).toBe("thread/archive");

  await threads.archive("thread_1", false);
  expect(calls[1]?.method).toBe("thread/unarchive");

  const forked = (await threads.fork("thread_1", { title: "branch" })) as { forkedThreadId: string | null };
  expect(forked.forkedThreadId).toBe("thread_new");
  expect(calls[2]?.params.title).toBe("branch");

  const title = (await threads.generateTitle("thread_1")) as { title: string };
  expect(title.title).toBe("Fix the build");

  const turns = (await threads.listTurns("thread_1", { limit: 5 })) as { cursor: string | null; turns: JsonValue[] };
  expect(turns.cursor).toBe("cursor_2");
  expect(JSON.stringify(turns.turns)).toContain("turn_1");
  expect(calls[4]?.params.limit).toBe(5);
});

test("thread search filters locally and goals read/set/clear", async () => {
  const { calls, request } = recorder();
  const threads = createThreadOperations({ request });
  const list: JsonValue[] = [
    { id: "a", title: "Fix the build" },
    { id: "b", title: "Ship the relay" },
  ];
  expect((threads.search("relay", list) as JsonValue[]).length).toBe(1);
  expect((threads.search("  ", list) as JsonValue[]).length).toBe(2);

  const read = (await threads.goal("thread_1", "read")) as { goal: JsonValue };
  expect(JSON.stringify(read.goal)).toContain("ship it");
  expect(calls.at(-1)?.method).toBe("thread/goal/get");
  const cleared = (await threads.goal("thread_1", "clear")) as { goal: JsonValue };
  expect(cleared.goal).toBe(null);
});

test("thread rename accepts the spellings the original bridge did", async () => {
  const { calls, request: call } = recorder();
  const threads = createThreadOperations({ request: call });
  const renamed = (await threads.rename("thread_1", "Release notes")) as {
    threadId: string;
    name: string;
    title: string;
  };
  expect(renamed.name).toBe("Release notes");
  expect(renamed.title).toBe("Release notes");
  expect(calls[0]?.method).toBe("thread/name/set");
  expect(calls[0]?.params).toEqual({ threadId: "thread_1", name: "Release notes" });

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
  const handler = createThreadHandler({ threads });
  // `conversationId` / `thread_name` are the original bridge's other spellings.
  expect(
    handler(request("thread/name/set", { conversationId: "thread_2", thread_name: "Nightly" }), context as never)
  ).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(JSON.parse(sent[0] ?? "{}").result.name).toBe("Nightly");

  handler(request("thread/name/set", { threadId: "thread_2" }), context as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const error = JSON.parse(sent[1] ?? "{}").error;
  expect(error.data.errorCode).toBe("missing_thread_name");
});

test("account actions stay local and leave the sign-in start to Codex", async () => {
  const { calls, request } = recorder();
  const action = createAccountActions({ request });
  // `account/login/start` is forwarded untouched, because the phone opens the URL
  // Codex returns (`CodexService+Account.swift:268`); it is not an account action.
  let unsupported = "";
  try {
    await action("account/login/start", {});
  } catch (error) {
    unsupported = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(unsupported).toBe("account_action_unknown");
  const cancelled = (await action("account/login/cancel", {})) as unknown as { cancelled: boolean };
  expect(cancelled.cancelled).toBe(true);
  const loggedOut = (await action("account/logout", {})) as unknown as { loggedOut: boolean };
  expect(loggedOut.loggedOut).toBe(true);
  expect(calls.length).toBe(2);
});

function request(method: string, params: JsonObject = {}): BridgeRpcRequest {
  return { id: "req_1", method, params, raw: JSON.stringify({ id: "req_1", method, params }) };
}

test("thread handler answers archive locally and reports unknown methods", async () => {
  const { request: call } = recorder();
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
  const handler = createThreadHandler({
    threads: createThreadOperations({ request: call }),
    preferences: {
      read: async () => ({ theme: "dark" }),
      write: async () => {},
    },
  });

  expect(handler(request("git/status"), context as never)).toBe(false);
  expect(handler(request("thread/archive", { threadId: "thread_1" }), context as never)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(sent.length).toBe(1);
  expect(JSON.parse(sent[0] ?? "{}").result.archived).toBe(true);

  expect(handler(request("desktop/preferences/read"), context as never)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(JSON.parse(sent[1] ?? "{}").result.theme).toBe("dark");
});

test("thread handler error paths return JSON-RPC errors with error codes", async () => {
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
  const handler = createThreadHandler({});
  handler(request("thread/archive"), context as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const error = JSON.parse(sent[0] ?? "{}").error;
  expect(error.code).toBe(-32000);
  expect(error.data.errorCode).toBe("thread_actions_unavailable");
});

test("activity subscriptions and desktop handoff aliases are answered", async () => {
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
  const handler = createThreadHandler({
    continueOnDesktop: async (threadId: string) => ({ success: true, threadId }),
  });
  handler(request("remodex/activity/subscribe", { threadId: "thread_1" }), context as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(JSON.parse(sent[0] ?? "{}").result.subscribed).toBe(true);

  expect(handler(request("desktop/continueOnMac", { threadId: "thread_1" }), context as never)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(JSON.parse(sent[1] ?? "{}").result.success).toBe(true);
  expect(JSON.parse(sent[1] ?? "{}").result.threadId).toBe("thread_1");

  handler(request("desktop/handoff", { threadId: "thread_2" }), context as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(JSON.parse(sent[2] ?? "{}").result.threadId).toBe("thread_2");
});
