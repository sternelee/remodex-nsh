// The bridge's pending ChatGPT sign-in: what starts it, what keeps it alive and
// what settles it. The original bridge kept the same record in memory
// (`phodex-bridge/src/bridge.js:848`).

import { expect, test } from "nsh/test";
import { createPendingAuthLoginStore, PENDING_LOGIN_TTL_MS } from "../src/bridge/pending-login";
import { createAccountActions } from "../src/bridge/threads";
import type { JsonObject, JsonValue } from "../src/core/json";

function recorder() {
  const calls: Array<{ method: string; params: JsonObject }> = [];
  const request = async (method: string, params: JsonObject): Promise<JsonValue> => {
    calls.push({ method, params });
    if (method === "account/login/start") return { loginId: "login_1", authUrl: "https://auth/secret" };
    if (method === "account/login/complete") return { success: true };
    return {};
  };
  return { calls, request };
}

test("a start reply records the login and its sign-in URL", () => {
  let clock = 1_000;
  const store = createPendingAuthLoginStore({ now: () => clock });
  store.observe({ id: 7, result: { loginId: "login_1", authUrl: "https://auth/x" } }, "account/login/start");
  expect(store.isInFlight()).toBe(true);
  const login = store.snapshot();
  expect(login?.loginId).toBe("login_1");
  expect(login?.authUrl).toBe("https://auth/x");
  expect(login?.requestId).toBe("7");
  expect(store.url()).toBe("https://auth/x");
});

test("a start reply missing either half leaves nothing to resume", () => {
  const store = createPendingAuthLoginStore();
  store.observe({ id: 1, result: { loginId: "login_1" } }, "account/login/start");
  expect(store.isInFlight()).toBe(false);
  store.observe({ id: 2, result: { authUrl: "https://auth/x" } }, "account/login/start");
  expect(store.isInFlight()).toBe(false);
});

test("a rejected start, a cancel and a logout all clear the login", () => {
  const store = createPendingAuthLoginStore();
  store.observe({ id: 1, result: { loginId: "login_1", authUrl: "https://auth/x" } }, "account/login/start");
  store.observe({ id: 2, error: { code: -32000, message: "nope" } }, "account/login/start");
  expect(store.isInFlight()).toBe(false);

  store.observe({ id: 3, result: { loginId: "login_2", authUrl: "https://auth/y" } }, "account/login/start");
  store.observe({ id: 4, result: {} }, "account/login/cancel");
  expect(store.isInFlight()).toBe(false);

  store.observe({ id: 5, result: { loginId: "login_3", authUrl: "https://auth/z" } }, "account/login/start");
  store.observe({ id: 6, result: {} }, "account/logout");
  expect(store.isInFlight()).toBe(false);
});

test("a completion for another login leaves this one in flight", () => {
  const store = createPendingAuthLoginStore();
  store.observe({ id: 1, result: { loginId: "login_1", authUrl: "https://auth/x" } }, "account/login/start");
  store.observe({ method: "account/login/completed", params: { loginId: "login_other", success: true } });
  expect(store.isInFlight()).toBe(true);
  store.observe({ method: "account/login/completed", params: { loginId: "login_1", success: true } });
  expect(store.isInFlight()).toBe(false);
});

test("a login Codex forgot expires instead of blocking the account", () => {
  let clock = 0;
  const store = createPendingAuthLoginStore({ now: () => clock });
  store.observe({ id: 1, result: { loginId: "login_1", authUrl: "https://auth/x" } }, "account/login/start");
  clock = PENDING_LOGIN_TTL_MS - 1;
  expect(store.isInFlight()).toBe(true);
  clock = PENDING_LOGIN_TTL_MS + 1;
  expect(store.isInFlight()).toBe(false);
  expect(store.url()).toBe("");
});

test("account actions forward the completion and clear the sign-in", async () => {
  const { calls, request } = recorder();
  const store = createPendingAuthLoginStore();
  const action = createAccountActions({ request, pendingLogin: store });

  // Codex answers `account/login/start` itself (the phone opens that URL), so the
  // store learns about it from the forwarded reply rather than from an action.
  store.observe(
    { id: 1, result: { loginId: "login_1", authUrl: "https://auth/secret" } },
    "account/login/start",
  );
  expect(store.isInFlight()).toBe(true);

  const completed = (await action("account/login/complete", {
    loginId: "login_1",
    callbackUrl: "phodex://auth/gpt/callback?code=abc",
  })) as { success: boolean };
  expect(completed.success).toBe(true);
  expect(calls[0]?.method).toBe("account/login/complete");
  expect(calls[0]?.params.loginId).toBe("login_1");
  expect(calls[0]?.params.callbackUrl).toBe("phodex://auth/gpt/callback?code=abc");
  expect(store.isInFlight()).toBe(false);
});

test("completing without a login id or call-back is refused before the Mac is asked", async () => {
  const { calls, request } = recorder();
  const action = createAccountActions({ request });
  let code = "";
  try {
    await action("account/login/complete", { loginId: "login_1" });
  } catch (error) {
    code = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(code).toBe("missing_login_callback");
  expect(calls.length).toBe(0);
});
