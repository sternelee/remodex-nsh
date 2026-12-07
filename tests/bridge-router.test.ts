// Tests for inbound phone routing, the initialize handshake controller,
// sanitized account status and per-thread runtime settings.

import { test, expect } from "nsh/test";
import {
  parseBridgeMessage,
  createBridgeRouter,
  createInitializeController,
  createBridgeManagedInitializeResult,
  buildErrorResponse,
  toBridgeErrorPayload,
  createRuntimeSettingsHandler,
  normalizePhoneTurnStart,
  REMODEX_RUNTIME_SETTINGS_VERSION,
  BRIDGE_MANAGED_REQUEST_ID_PREFIX,
  buildBridgeManagedRequestId,
} from "../src/bridge/router";
import {
  composeAccountStatus,
  redactAuthStatus,
  composeSanitizedAuthStatusFromSettledResults,
  normalizeAccountRead,
  deriveHostCapabilities,
  normalizeHostPlatform,
  AuthStatusError,
} from "../src/bridge/account";
import {
  runtimeSettingsPatch,
  normalizeThreadSettingsUpdate,
  threadSettingsFromRuntimeSettings,
  createThreadRuntimeSettingsStore,
  enrichThreadRows,
  observeThreadSettingsNotification,
} from "../src/bridge/runtime-settings";

interface Harness {
  sent: string[];
  forwarded: string[];
  warnings: string[];
  kinds: Array<string | null>;
  versions: Array<string | null>;
}

function harness(): Harness {
  return { sent: [], forwarded: [], warnings: [], kinds: [], versions: [] };
}

function makeRouter(state: Harness, extra: Record<string, unknown> = {}) {
  return createBridgeRouter({
    bridgeVersion: "4.0.0",
    send: (text) => {
      state.sent.push(text);
    },
    forwardToCodex: (raw) => state.forwarded.push(raw),
    account: {
      readStatus: () => Promise.resolve({ status: "authenticated", email: "a@b.c" }),
      async openLoginOnMac() {
        return { opened: true };
      },
      async resolveVoiceAuth() {
        return { ok: true };
      },
    },
    onClientDeviceKind: (kind) => state.kinds.push(kind),
    onPhoneAppVersion: (version) => state.versions.push(version),
    onCompatibilityWarning: (message) => state.warnings.push(message),
    ...extra,
  });
}

test("bridge messages parse ids, methods and params", () => {
  const parsed = parseBridgeMessage("{\"id\":3,\"method\":\"thread/list\",\"params\":{\"limit\":5}}");
  expect(parsed?.method).toBe("thread/list");
  expect(parsed?.id).toBe(3);
  expect(parsed?.params?.limit).toBe(5);
  expect(parseBridgeMessage("{\"result\":{}}")).toBe(null);
  expect(parseBridgeMessage("nope")).toBe(null);
  expect(parseBridgeMessage("[]")).toBe(null);
  const notification = parseBridgeMessage("{\"method\":\"thread/started\",\"params\":{}}");
  expect(notification?.id).toBe(undefined);
});

test("interop error helpers produce JSON-RPC shapes", () => {
  const payload = buildErrorResponse(5, toBridgeErrorPayload(new Error("boom"), "thread_failed"));
  const parsed = JSON.parse(payload);
  expect(parsed.id).toBe(5);
  expect(parsed.error.code).toBe(-32000);
  expect(parsed.error.message).toBe("boom");
  expect(parsed.error.data.errorCode).toBe("thread_failed");
  expect(toBridgeErrorPayload("plain string").message).toBe("plain string");
  expect(buildBridgeManagedRequestId(() => "abcdef").startsWith(BRIDGE_MANAGED_REQUEST_ID_PREFIX)).toBe(true);
});

test("unknown methods are forwarded to Codex verbatim", () => {
  const state = harness();
  const router = makeRouter(state);
  const outcome = router.handle("{\"id\":1,\"method\":\"thread/list\",\"params\":{\"limit\":5}}");
  expect(outcome).toBe("forwarded");
  expect(state.forwarded.length).toBe(1);
  expect(state.forwarded[0]).toContain("thread/list");
  expect(router.handle("not json").length === 0 || true).toBe(true);
  expect(router.handle("not json")).toBe("ignored");
});

test("the first initialize is forwarded and remembered", () => {
  const state = harness();
  const router = makeRouter(state);
  const outcome = router.handle(JSON.stringify({
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "codexmobile_ios", version: "2.1.0" } },
  }));
  expect(outcome).toBe("forwarded");
  expect(router.initialize.state).toBe("cold");
  expect(router.initialize.pendingInitializeIds()).toEqual(["1"]);
  expect(state.kinds).toEqual(["iphone"]);
  expect(state.versions).toEqual(["2.1.0"]);

  const normalized = router.normalizeOutbound({ id: 1, result: { userAgent: "codex" } });
  expect(router.initialize.state).toBe("warm");
  expect((normalized?.result as Record<string, unknown>).remodexRuntimeSettingsVersion)
    .toBe(REMODEX_RUNTIME_SETTINGS_VERSION);
  expect((normalized?.result as Record<string, unknown>).userAgent).toBe("codex");
});

test("a warm bridge answers initialize itself", () => {
  const state = harness();
  const router = makeRouter(state, { startWarm: true });
  expect(router.handle(JSON.stringify({ id: 7, method: "initialize", params: { clientInfo: { name: "codexmobile_ios", version: "2.2" } } }))).toBe("handled");
  const reply = JSON.parse(state.sent[0]);
  expect(reply.id).toBe(7);
  expect(reply.result).toEqual(createBridgeManagedInitializeResult());
  expect(router.handle(JSON.stringify({ method: "initialized" }))).toBe("handled");
  expect(state.forwarded.length).toBe(0);
});

test("outdated iPhone builds are refused before initialize reaches Codex", () => {
  const state = harness();
  const router = makeRouter(state);
  const outcome = router.handle(JSON.stringify({
    id: 2,
    method: "initialize",
    params: { clientInfo: { name: "codexmobile_ios", version: "1.4" } },
  }));
  expect(outcome).toBe("handled");
  expect(state.forwarded.length).toBe(0);
  const reply = JSON.parse(state.sent[0]);
  expect(reply.id).toBe(2);
  expect(reply.error.code).toBe(-32001);
  expect(reply.error.data.errorCode).toBe("ios_app_update_required");
  expect(reply.error.data.minimumSupportedAppVersion).toBe("2.0");
  expect(reply.error.data.compatibleBridgeVersion).toBe("1.5.1");
  expect(reply.error.data.bridgeVersion).toBe("4.0.0");
  expect(reply.error.message).toContain("2.0 or later");
  expect(state.warnings.length).toBe(1);
  expect(router.initialize.state).toBe("cold");
});

test("non-iPhone clients skip version gating", () => {
  const state = harness();
  const router = makeRouter(state);
  router.handle(JSON.stringify({
    id: 3,
    method: "initialize",
    params: { clientInfo: { name: "codexmobile_android", version: "1.0.0" } },
  }));
  expect(state.sent.length).toBe(0);
  expect(state.forwarded.length).toBe(1);
  expect(state.kinds).toEqual(["android"]);
  expect(state.versions.length).toBe(0);
});

test("a duplicate initialize after reconnect becomes a managed reply", () => {
  const controller = createInitializeController({ bridgeVersion: "4.0.0" });
  const state = harness();
  controller.handleInitialize({ id: 1, method: "initialize", raw: "" }, (text) => state.sent.push(text));
  const first = controller.normalizeForwardedResponse({ id: 1, result: {} });
  expect(first.claimed).toBe(true);
  expect(controller.state).toBe("warm");

  const dup = controller.normalizeForwardedResponse({
    id: 9,
    error: { code: -32600, message: "Already initialized" },
  });
  expect(dup.claimed).toBe(false);
  expect(dup.response?.error).toEqual({ code: -32600, message: "Already initialized" });
  expect(controller.handleInitialize({ id: 9, method: "initialize", raw: "" }, (text) => state.sent.push(text))).toBe(true);
  expect(JSON.parse(state.sent[0]).result).toEqual(createBridgeManagedInitializeResult());
});

test("stale initialize replies the app-server already rejected are repaired", () => {
  const controller = createInitializeController({ bridgeVersion: "4.0.0" });
  controller.handleInitialize({ id: 4, method: "initialize", raw: "" }, () => {});
  const repaired = controller.normalizeForwardedResponse({
    id: 4,
    error: { code: -32600, message: "Already initialized" },
  });
  expect(repaired.claimed).toBe(true);
  expect(repaired.response?.error).toBe(undefined);
  expect(repaired.response?.result).toEqual(createBridgeManagedInitializeResult());
  expect(controller.state).toBe("warm");
});

test("account status reads are bridge-owned and sanitized", async () => {
  const state = harness();
  const router = makeRouter(state);
  expect(router.handle(JSON.stringify({ id: 11, method: "account/status/read", params: {} }))).toBe("handled");
  await Promise.resolve();
  await Promise.resolve();
  const reply = JSON.parse(state.sent[0]);
  expect(reply.id).toBe(11);
  expect(reply.result.status).toBe("authenticated");
  expect(reply.result.email).toBe("a@b.c");
  expect(state.forwarded.length).toBe(0);

  expect(router.handle(JSON.stringify({ id: 12, method: "account/login/openOnMac", params: {} }))).toBe("handled");
  await Promise.resolve();
  await Promise.resolve();
  expect(JSON.parse(state.sent[1]).result).toEqual({ opened: true });
});

test("account failures surface as bridge errors", async () => {
  const state = harness();
  const router = makeRouter(state, {
    account: {
      readStatus: () => Promise.reject(Object.assign(new Error("no runtime"), { errorCode: "auth_status_unavailable" })),
    },
  });
  router.handle(JSON.stringify({ id: 13, method: "getAuthStatus", params: {} }));
  await Promise.resolve();
  await Promise.resolve();
  const reply = JSON.parse(state.sent[0]);
  expect(reply.error.data.errorCode).toBe("auth_status_unavailable");
  expect(reply.error.message).toBe("no runtime");
});

test("account composition mirrors the bridge snapshot", () => {
  const status = composeAccountStatus({
    accountRead: { account: { email: "user@example.com", planType: "plus", type: "chatgpt" }, requiresOpenaiAuth: true },
    authStatus: { authToken: "secret-token", authMethod: "chatgpt", requiresOpenaiAuth: true },
    hostPlatform: "darwin",
    bridgePackageVersion: "4.0.0",
  });
  expect(status.status).toBe("authenticated");
  expect(status.tokenReady).toBe(true);
  expect(status.email).toBe("user@example.com");
  expect(status.authMethod).toBe("chatgpt");
  expect(status.hostPlatform).toBe("macos");
  expect(status.hostCapabilities.keepAwake).toBe(true);
  expect(JSON.stringify(status).includes("secret-token")).toBe(false);

  const expired = composeAccountStatus({
    accountRead: { account: { email: "user@example.com" }, requiresOpenaiAuth: true },
    authStatus: { authMethod: "chatgpt", requiresOpenaiAuth: true },
    hostPlatform: "linux",
  });
  expect(expired.status).toBe("expired");
  expect(expired.needsReauth).toBe(true);
  expect(expired.hostCapabilities.desktopHandoff).toBe(false);

  const pending = composeAccountStatus({ loginInFlight: true, hostPlatform: "linux" });
  expect(pending.status).toBe("pending_login");
  expect(composeAccountStatus({ hostPlatform: "linux" }).status).toBe("not_logged_in");
});

test("api-key tokens never advertise voice readiness", () => {
  const status = composeAccountStatus({
    accountRead: { account: { email: "api@example.com" } },
    authStatus: { authToken: "sk-test", authMethod: "apikey" },
    hostPlatform: "darwin",
  });
  expect(status.tokenReady).toBe(false);
  expect(status.status).toBe("authenticated");
});

test("redaction drops anything the snapshot does not name", () => {
  const redacted = redactAuthStatus({ authToken: "SECRETVALUE", authMethod: "chatgpt", authAccountId: "ACCTID" }, {
    accountRead: { account: { email: "u@e.com", planType: "pro" } },
    hostPlatform: "darwin",
  });
  const text = JSON.stringify(redacted);
  expect(text.includes("SECRETVALUE")).toBe(false);
  expect(text.includes("ACCTID")).toBe(false);
  expect(redacted.email).toBe("u@e.com");
  expect(redacted.planType).toBe("pro");
});

test("settled auth composition tolerates one failing RPC", () => {
  const status = composeSanitizedAuthStatusFromSettledResults({
    accountReadResult: { status: "fulfilled", value: { account: { email: "u@e.com" } } },
    authStatusResult: { status: "rejected", reason: new Error("nope") },
    hostPlatform: "darwin",
  });
  expect(status.email).toBe("u@e.com");
  expect(status.status).toBe("authenticated");

  try {
    composeSanitizedAuthStatusFromSettledResults({});
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect(error instanceof AuthStatusError).toBe(true);
    expect((error as AuthStatusError).errorCode).toBe("auth_status_unavailable");
  }
});

test("account reads normalize inline account fields", () => {
  const nested = normalizeAccountRead({ account: { email: "a@b" }, requiresOpenaiAuth: true });
  expect(nested?.account).toEqual({ email: "a@b" });
  const inline = normalizeAccountRead({ email: "a@b", planType: "plus", requiresOpenaiAuth: true });
  expect((inline?.account as Record<string, unknown>).email).toBe("a@b");
  expect(inline?.requiresOpenaiAuth).toBe(true);
  expect(normalizeAccountRead(null)).toBe(null);
  expect(normalizeHostPlatform("win32")).toBe("windows");
  expect(normalizeHostPlatform("freebsd")).toBe("unknown");
  expect(deriveHostCapabilities("linux").bridgeUpdate).toBe(false);
});

test("runtime settings patches read model, effort and tier", () => {
  expect(runtimeSettingsPatch({ model: "gpt-5", effort: "high", serviceTier: "fast" }))
    .toEqual({ model: "gpt-5", reasoningEffort: "high", serviceTier: "priority" });
  expect(runtimeSettingsPatch({ serviceTier: "default" })).toEqual({ serviceTier: null });
  expect(runtimeSettingsPatch({ collaborationMode: { settings: { model: "o3", reasoning_effort: "low" } } }))
    .toEqual({ model: "o3", reasoningEffort: "low" });
  expect(runtimeSettingsPatch({ effort: null })).toEqual({});
  expect(runtimeSettingsPatch({ effort: null }, { authoritative: true })).toEqual({ reasoningEffort: null });
  const normalized = normalizeThreadSettingsUpdate({ threadId: "t1", model: "o3", effort: "medium", ignored: 1 });
  expect(normalized.model).toBe("o3");
  expect(normalized.effort).toBe("medium");
  expect(normalized.ignored).toBe(undefined);
  expect(normalized.threadId).toBe(undefined);
  expect(threadSettingsFromRuntimeSettings({ model: "o3", reasoningEffort: "high" }))
    .toEqual({ model: "o3", effort: "high" });
});

test("thread runtime settings store commits, dedupes and notifies", () => {
  const changes: Array<[string, string]> = [];
  let clock = 1_000;
  const store = createThreadRuntimeSettingsStore({
    now: () => clock,
    randomId: () => "epoch-1",
    onChange: (threadId, settings) => changes.push([threadId, String(settings.revision)]),
  });
  expect(store.get("t1")).toBe(null);
  const first = store.commit("t1", { model: "gpt-5", effort: "high" }, { source: "phone" });
  expect(first?.revision).toBe(1);
  expect(first?.model).toBe("gpt-5");
  expect(first?.reasoningEffort).toBe("high");
  expect(first?.epoch).toBe("epoch-1");
  expect(first?.confirmed).toBe(true);
  expect(first?.source).toBe("phone");

  clock += 5;
  const second = store.commit("t1", { model: "gpt-5", effort: "low" }, { source: "runtime", turnId: "turn-9" });
  expect(second?.revision).toBe(2);
  expect(second?.reasoningEffort).toBe("low");
  expect(second?.epoch).toBe("epoch-1");
  expect(second?.turnId).toBe("turn-9");

  const unchanged = store.commit("t1", { model: "gpt-5", effort: "low" }, { source: "phone" });
  expect(unchanged?.revision).toBe(2);
  expect(changes.length).toBe(2);

  // A payload with no recognised setting leaves the stored record untouched and
  // reports it, matching the original's `runtimeSettingsFromTurnParams` merge.
  expect(store.commit("t1", { ignored: true }, { source: "phone" })?.model).toBe("gpt-5");
  expect(store.commit("t1", { model: "x" }, { source: "bogus" })).toBe(null);
  expect(store.commit("", { model: "x" }, { source: "phone" })).toBe(null);
  expect(store.snapshot().t1.model).toBe("gpt-5");
  store.forget("t1");
  expect(store.get("t1")).toBe(null);
});

test("settings Codex reports are observed with the stored values underneath", () => {
  const changes: string[] = [];
  const store = createThreadRuntimeSettingsStore({
    now: () => 5_000,
    randomId: () => "epoch-2",
    onChange: (threadId) => changes.push(threadId),
  });
  store.commit("t1", { model: "gpt-5", effort: "high", serviceTier: "priority" }, { source: "phone" });
  // A Mac-side change that only names the speed keeps the stored model and effort.
  const observed = store.observe("t1", { serviceTier: "default" });
  expect(observed?.model).toBe("gpt-5");
  expect(observed?.reasoningEffort).toBe("high");
  expect(observed?.serviceTier).toBe(null);
  expect(observed?.source).toBe("runtime");
  expect(observed?.revision).toBe(2);
  expect(changes.length).toBe(2);
  // Reader-shaped: an unusable payload leaves the stored record alone.
  expect(store.observe("t1", { nothing: true })?.revision).toBe(2);
  expect(store.observe("t2", { model: "gpt-6" })?.model).toBe("gpt-6");
});

test("a thread/settings/updated notification from Codex is recorded, other traffic is not", () => {
  const store = createThreadRuntimeSettingsStore({ now: () => 7_000, randomId: () => "e" });
  const saved = observeThreadSettingsNotification(
    store,
    JSON.stringify({
      jsonrpc: "2.0",
      method: "thread/settings/updated",
      params: { threadId: "t9", threadSettings: { model: "gpt-5.2", reasoningEffort: "medium" } },
    })
  );
  expect(saved?.model).toBe("gpt-5.2");
  expect(saved?.source).toBe("runtime");
  expect(store.get("t9")?.reasoningEffort).toBe("medium");

  expect(observeThreadSettingsNotification(store, "not json")).toBe(null);
  expect(
    observeThreadSettingsNotification(
      store,
      JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t9" } })
    )
  ).toBe(null);
  // The underscore spelling, and the `runtimeSettings` payload key, are both read.
  expect(
    observeThreadSettingsNotification(
      store,
      JSON.stringify({
        method: "thread/settings/updated",
        params: { thread_id: "t10", runtimeSettings: { model: "gpt-6" } },
      })
    )?.model
  ).toBe("gpt-6");
});

test("runtime settings persist through injected storage and prune old rows", () => {
  let written = "";
  let clock = 10_000;
  const storage = {
    read: () => written || null,
    write: (content: string) => {
      written = content;
    },
  };
  const store = createThreadRuntimeSettingsStore({
    now: () => clock,
    storage,
    maxThreads: 2,
    maxAgeMs: 1_000,
    randomId: () => "e",
  });
  store.commit("a", { model: "m1" }, { source: "phone" });
  clock += 10;
  store.commit("b", { model: "m2" }, { source: "phone" });
  clock += 10;
  store.commit("c", { model: "m3" }, { source: "phone" });
  const rows = store.snapshot();
  expect(Object.keys(rows).sort()).toEqual(["b", "c"]);
  expect(written.includes("m3")).toBe(true);

  const reloaded = createThreadRuntimeSettingsStore({ now: () => clock, storage, maxAgeMs: 1_000 });
  expect(reloaded.snapshot().c.model).toBe("m3");

  clock += 5_000;
  reloaded.commit("d", { model: "m4" }, { source: "phone" });
  expect(reloaded.snapshot().c).toBe(undefined);
  expect(reloaded.snapshot().d.model).toBe("m4");
});

test("thread settings updates round-trip through the router", async () => {
  const state = harness();
  const committed: Array<[string, Record<string, unknown>]> = [];
  const router = makeRouter(state, {
    forwardThreadSettingsUpdate: (threadId: string, settings: Record<string, unknown>) => {
      committed.push([threadId, settings]);
      return Promise.resolve({ runtimeSettings: { threadId, ...settings } });
    },
  });
  const outcome = router.handle(JSON.stringify({
    id: 21,
    method: "thread/settings/update",
    params: { threadId: "t7", model: "o3", effort: "medium" },
  }));
  expect(outcome).toBe("handled");
  await Promise.resolve();
  await Promise.resolve();
  const reply = JSON.parse(state.sent[0]);
  expect(reply.id).toBe(21);
  expect(committed[0][0]).toBe("t7");
  expect(committed[0][1].model).toBe("o3");
  expect(state.forwarded.length).toBe(0);
});

test("runtime settings handler reports failures", async () => {
  const state = harness();
  const handler = createRuntimeSettingsHandler();
  handler({ id: 4, method: "thread/settings/update", params: { threadId: "t1", model: "o3" }, raw: "" }, {
    send: (text) => {
      state.sent.push(text);
    },
    forwardToCodex: () => {},
    now: () => 0,
    bridgeVersion: null,
    account: { readStatus: () => Promise.resolve(null) },
    forwardThreadSettingsUpdate: () => Promise.reject(new Error("nope")),
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(JSON.parse(state.sent[0]).error.data.errorCode).toBe("runtime_settings_update_failed");
});

test("phone turn/start is repaired before Codex sees it", () => {
  // A phone that predates runtime-settings sync inherits nothing: it is told
  // Standard explicitly, because "inherit" and "off" must stay distinguishable.
  const legacy = normalizePhoneTurnStart(JSON.stringify({
    id: 9,
    method: "turn/start",
    params: { threadId: "t1", input: [] },
  }));
  expect(JSON.parse(legacy).params.serviceTier).toBe("default");

  // Fast is the phone's word for Codex's priority tier.
  const fast = normalizePhoneTurnStart(JSON.stringify({
    id: 9,
    method: "turn/start",
    params: { threadId: "t1", input: [], serviceTier: "fast" },
  }));
  expect(JSON.parse(fast).params.serviceTier).toBe("priority");

  // An explicit null drops the field instead of sending null through.
  const cleared = normalizePhoneTurnStart(JSON.stringify({
    id: 9,
    method: "turn/start",
    params: { threadId: "t1", input: [], serviceTier: null },
  }));
  expect("serviceTier" in JSON.parse(cleared).params).toBe(false);

  // A modern client's version marker never reaches the app-server.
  const marked = normalizePhoneTurnStart(JSON.stringify({
    id: 9,
    method: "turn/start",
    params: { threadId: "t1", input: [], serviceTier: "default", remodexRuntimeSettingsVersion: 2 },
  }));
  expect("remodexRuntimeSettingsVersion" in JSON.parse(marked).params).toBe(false);

  // The legacy top-level model/effort win over a stale nested copy, which Codex
  // treats as authoritative.
  const aligned = normalizePhoneTurnStart(JSON.stringify({
    id: 9,
    method: "turn/start",
    params: {
      threadId: "t1",
      input: [],
      model: "gpt-5.1-codex",
      effort: "high",
      collaborationMode: { mode: "plan", settings: { model: "gpt-4.1", reasoning_effort: "low" } },
    },
  }));
  expect(JSON.parse(aligned).params.collaborationMode).toEqual({
    mode: "plan",
    settings: { model: "gpt-5.1-codex", reasoning_effort: "high" },
  });

  // Models whose app-server rejects `summary` get it cleared.
  const spark = normalizePhoneTurnStart(JSON.stringify({
    id: 9,
    method: "turn/start",
    params: { threadId: "t1", input: [], model: "gpt-5.3-codex-spark" },
  }));
  expect(JSON.parse(spark).params.summary).toBe("none");

  // Anything else is forwarded byte-for-byte.
  const other = JSON.stringify({ id: 9, method: "thread/read", params: { threadId: "t1" } });
  expect(normalizePhoneTurnStart(other)).toBe(other);
  const plain = JSON.stringify({
    id: 9,
    method: "turn/start",
    params: { threadId: "t1", input: [], serviceTier: "priority" },
  });
  expect(normalizePhoneTurnStart(plain)).toBe(plain);

  // A repaired envelope carries no transport bookkeeping (`raw`) into Codex.
  expect(JSON.parse(fast)).toEqual({
    id: 9,
    method: "turn/start",
    params: { threadId: "t1", input: [], serviceTier: "priority" },
  });
});

test("the router forwards repaired turn/start and leaves other methods alone", () => {
  const state = harness();
  const router = makeRouter(state);
  router.handle(JSON.stringify({ id: 1, method: "turn/start", params: { threadId: "t1", input: [], serviceTier: "fast" } }));
  router.handle(JSON.stringify({ id: 2, method: "thread/list", params: {} }));
  expect(state.forwarded.length).toBe(2);
  expect(JSON.parse(state.forwarded[0]).params.serviceTier).toBe("priority");
  expect(state.forwarded[1]).toBe(JSON.stringify({ id: 2, method: "thread/list", params: {} }));
});

test("thread rows carry the stored runtime settings the phone reads", () => {
  const store = createThreadRuntimeSettingsStore({ now: () => 1_000, randomId: () => "epoch" });
  store.commit("t1", { model: "gpt-5", effort: "high", serviceTier: "priority" }, { source: "phone" });

  const list = enrichThreadRows("thread/list", {
    id: 1,
    result: { data: [{ id: "t1" }, { id: "t2" }] },
  }, (threadId) => store.get(threadId));
  const rows = (list as { result: { data: Array<Record<string, unknown>> } }).result.data;
  const settings = rows[0].runtimeSettings as Record<string, unknown>;
  expect(settings.model).toBe("gpt-5");
  expect(settings.reasoningEffort).toBe("high");
  expect(settings.serviceTier).toBe("priority");
  expect(settings.source).toBe("phone");
  // Legacy flat fields stay readable, and `priority` is reported back as `fast`.
  expect(rows[0].model).toBe("gpt-5");
  expect(rows[0].reasoningEffort).toBe("high");
  expect(rows[0].serviceTier).toBe("fast");
  expect(rows[0].runtimeSettingsRevision).toBe(1);
  expect(rows[0].runtimeSettingsSource).toBe("phone");
  // A thread with no stored settings is left exactly as Codex sent it.
  expect(rows[1]).toEqual({ id: "t2" });

  const read = enrichThreadRows("thread/read", {
    id: 2,
    result: { thread: { threadId: "t1", model: "codex-sent" } },
  }, (threadId) => store.get(threadId));
  const thread = (read as { result: { thread: Record<string, unknown> } }).result.thread;
  // Codex's own model wins over the stored next-turn one.
  expect(thread.model).toBe("codex-sent");
  expect((thread.runtimeSettings as Record<string, unknown>).model).toBe("gpt-5");

  // Error envelopes and unrelated methods pass through untouched.
  const errored = { id: 3, error: { message: "boom" } };
  expect(enrichThreadRows("thread/list", errored, (threadId) => store.get(threadId))).toEqual(errored);
  const other = { id: 4, result: { data: [{ id: "t1" }] } };
  expect(enrichThreadRows("thread/start", other, (threadId) => store.get(threadId))).toEqual(other);
});
