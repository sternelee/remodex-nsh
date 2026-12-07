// The phone's ChatGPT sign-in mirror: reuse, expiry and the call-back check.
// The original lives in `CodexService+Account.swift` (login state, call-back
// state and `isExpectedGPTLoginCallbackURL`).

import { expect, test } from "nsh/test";
import {
  LOGIN_CALLBACK_TTL_MS,
  callbackExpired,
  currentCallback,
  currentLogin,
  decodeLoginStart,
  isExpectedLoginCallback,
  loginCallbackFrom,
  loginCompleteParams,
  loginStartParams,
  type GptLoginCallback,
  type PendingGptLogin,
} from "../src/ui/phone-login";
import { threadIdFromLink } from "../src/ui/phone-links";
import { parsePhoneProfile, serializePhoneProfile } from "../src/client/profile";

const login = (overrides: Partial<PendingGptLogin> = {}): PendingGptLogin => ({
  loginId: "login-123",
  authUrl: "https://chatgpt.com/auth/login",
  startedAt: 0,
  expiresAt: null,
  ...overrides,
});

test("account/login/start params and its reply keep the Swift spelling", () => {
  expect(loginStartParams().type).toBe("chatgpt");
  const decoded = decodeLoginStart({ loginId: "login-123", authUrl: "https://a/b", expiresAt: 500 });
  expect(decoded?.loginId).toBe("login-123");
  expect(decoded?.authUrl).toBe("https://a/b");
  expect(decoded?.expiresAt).toBe(500);
  // The bridge and Codex both accept snake_case.
  const snake = decodeLoginStart({ login_id: "login-2", auth_url: "https://c/d" });
  expect(snake?.loginId).toBe("login-2");
  expect(snake?.authUrl).toBe("https://c/d");
  expect(snake?.expiresAt).toBe(null);
  expect(decodeLoginStart({ loginId: "only-an-id" })).toBe(null);
  expect(decodeLoginStart(null)).toBe(null);
});

test("a login is reused until Codex's own deadline passes", () => {
  const withDeadline = login({ expiresAt: 5_000 });
  expect(currentLogin(withDeadline, 4_999)?.loginId).toBe("login-123");
  expect(currentLogin(withDeadline, 5_000)).toBe(null);
  // No deadline at all means the login stays usable.
  expect(currentLogin(login(), 10_000_000)?.loginId).toBe("login-123");
  expect(currentLogin(null, 1)).toBe(null);
});

test("a call-back only counts for ten minutes", () => {
  const callback: GptLoginCallback = {
    loginId: "login-123",
    callbackUrl: "phodex://auth/gpt/callback?code=abc",
    createdAt: 1_000,
  };
  expect(callbackExpired(callback, 1_000 + LOGIN_CALLBACK_TTL_MS - 1)).toBe(false);
  expect(callbackExpired(callback, 1_000 + LOGIN_CALLBACK_TTL_MS)).toBe(true);
  expect(currentCallback(callback, 1_000 + LOGIN_CALLBACK_TTL_MS)).toBe(null);
  expect(currentCallback(callback, 2_000)?.loginId).toBe("login-123");
});

test("only the app's own scheme, auth host and gpt path is a call-back", () => {
  expect(isExpectedLoginCallback("phodex://auth/gpt/callback?code=abc")).toBe(true);
  // Case is ignored on the scheme and the path, as in the Swift check.
  expect(isExpectedLoginCallback("PHODEX://auth/GPT/Callback?code=abc")).toBe(true);
  expect(isExpectedLoginCallback("phodex://auth/gpt/callback/extra?code=abc")).toBe(true);
  expect(isExpectedLoginCallback("phodex://thread/thread_1")).toBe(false);
  expect(isExpectedLoginCallback("phodex://auth/gpt/other")).toBe(false);
  expect(isExpectedLoginCallback("other://auth/gpt/callback")).toBe(false);
  expect(isExpectedLoginCallback("")).toBe(false);
});

test("capturing a call-back needs a login to complete", () => {
  const captured = loginCallbackFrom("phodex://auth/gpt/callback?code=abc", "login-123", 42);
  expect(captured.ok).toBe(true);
  if (captured.ok) {
    expect(captured.callback.loginId).toBe("login-123");
    expect(captured.callback.callbackUrl).toBe("phodex://auth/gpt/callback?code=abc");
    expect(captured.callback.createdAt).toBe(42);
  }
  const wrongLink = loginCallbackFrom("phodex://thread/thread_1", "login-123", 42);
  expect(wrongLink.ok).toBe(false);
  if (!wrongLink.ok) expect(wrongLink.reason.includes("call-back")).toBe(true);
  const noLogin = loginCallbackFrom("phodex://auth/gpt/callback?code=abc", "", 42);
  expect(noLogin.ok).toBe(false);
});

test("account/login/complete sends both halves Codex needs", () => {
  const params = loginCompleteParams(" login-123 ", " phodex://auth/gpt/callback?code=abc ");
  expect(params.loginId).toBe("login-123");
  expect(params.callbackUrl).toBe("phodex://auth/gpt/callback?code=abc");
});

test("task links route the way the Swift deep-link router does", () => {
  expect(threadIdFromLink("phodex://thread/thread_1")).toBe("thread_1");
  expect(threadIdFromLink("phodex://threads/thread_2")).toBe("thread_2");
  expect(threadIdFromLink("phodex:///thread/thread_3")).toBe("thread_3");
  expect(threadIdFromLink("phodex://open?threadId=thread_4")).toBe("thread_4");
  expect(threadIdFromLink("phodex://open?thread=thread_5")).toBe("thread_5");
  // A sign-in call-back is not a task, and a foreign scheme is not ours.
  expect(threadIdFromLink("phodex://auth/gpt/callback?code=abc")).toBe(null);
  expect(threadIdFromLink("https://example.com/thread/thread_1")).toBe(null);
  expect(threadIdFromLink("")).toBe(null);
});

test("the sign-in survives a relaunch and stays with the Mac that started it", () => {
  const profile = {
    phoneDeviceId: "dev_phone_1",
    stored: { kind: "identity" as const, x: "x", d: "d" },
    trustedMac: { macDeviceId: "dev_mac_1", relayUrl: "wss://relay.test", displayName: "Mac" },
    pendingLogin: {
      macDeviceId: "dev_mac_1",
      loginId: "login-123",
      authUrl: "https://chatgpt.com/auth/login",
      startedAt: 1_000,
      expiresAt: null,
    },
    pendingLoginCallback: {
      macDeviceId: "dev_mac_1",
      loginId: "login-123",
      callbackUrl: "phodex://auth/gpt/callback?code=abc",
      createdAt: 2_000,
    },
  };
  const restored = parsePhoneProfile(JSON.parse(serializePhoneProfile(profile)));
  expect(restored?.pendingLogin?.loginId).toBe("login-123");
  expect(restored?.pendingLogin?.expiresAt).toBe(null);
  expect(restored?.pendingLoginCallback?.callbackUrl).toBe("phodex://auth/gpt/callback?code=abc");
  // An unusable record is dropped instead of producing a half-read login.
  const broken = parsePhoneProfile({ ...profile, pendingLogin: { macDeviceId: "dev_mac_1" } });
  expect(broken?.pendingLogin).toBe(undefined);
  expect(broken?.pendingLoginCallback?.loginId).toBe("login-123");
});
