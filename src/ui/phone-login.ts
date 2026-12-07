// ChatGPT sign-in on the phone side: the pending login, its call-back URL, and
// the two request shapes Codex expects.
//
// The Mac bridge owns the OAuth exchange; this module only mirrors the Swift
// client's `CodexGPTLoginState` / `CodexGPTLoginCallbackState`. A login is
// reusable while it has not expired, a call-back is only honoured for ten
// minutes, and the browser only counts as a real call-back when it matches the
// app's own scheme, host and path (`phodex://auth/gpt/callback?code=…`).

import { asTrimmedString, isJsonObject } from "../core/json";

/** `PHODEX_CHATGPT_CALLBACK_SCHEME` in the shipping app's xcconfig. */
export const DEFAULT_LOGIN_CALLBACK_SCHEME = "phodex";
/** A browser call-back older than this is dropped instead of completed. */
export const LOGIN_CALLBACK_TTL_MS = 10 * 60_000;
const CALLBACK_HOST = "auth";
const CALLBACK_PATH = "/gpt/callback";

export interface PendingGptLogin {
  loginId: string;
  authUrl: string;
  startedAt: number;
  /** `account/login/start` may hand back its own expiry; absent means "no deadline". */
  expiresAt: number | null;
}

export interface GptLoginCallback {
  loginId: string;
  callbackUrl: string;
  createdAt: number;
}

export interface GptLoginStart {
  loginId: string;
  authUrl: string;
  expiresAt: number | null;
}

/** The params both the Mac and the phone send to begin a ChatGPT login. */
export function loginStartParams(): { type: string } {
  return { type: "chatgpt" };
}

/** `account/login/complete`: the browser's call-back goes to Codex to be exchanged. */
export function loginCompleteParams(loginId: string, callbackUrl: string): {
  loginId: string;
  callbackUrl: string;
} {
  return { loginId: asTrimmedString(loginId), callbackUrl: asTrimmedString(callbackUrl) };
}

/** Reads `account/login/start`'s reply, tolerating the snake_case spelling. */
export function decodeLoginStart(value: unknown): GptLoginStart | null {
  if (!isJsonObject(value)) return null;
  const loginId = asTrimmedString(value.loginId) || asTrimmedString(value.login_id);
  const authUrl = asTrimmedString(value.authUrl) || asTrimmedString(value.auth_url);
  if (!loginId || !authUrl) return null;
  const rawExpiry = value.expiresAt ?? value.expires_at;
  const expiresAt = typeof rawExpiry === "number" && Number.isFinite(rawExpiry) ? rawExpiry : null;
  return { loginId, authUrl, expiresAt };
}

/** True once Codex's own deadline (when it set one) has passed. */
export function loginExpired(login: PendingGptLogin, now: number): boolean {
  return login.expiresAt !== null && login.expiresAt <= now;
}

export function callbackExpired(callback: GptLoginCallback, now: number): boolean {
  return callback.createdAt + LOGIN_CALLBACK_TTL_MS <= now;
}

/** Drops a stale login, the way `currentPendingGPTLogin()` does. */
export function currentLogin(login: PendingGptLogin | null, now: number): PendingGptLogin | null {
  if (!login) return null;
  return loginExpired(login, now) ? null : login;
}

export function currentCallback(
  callback: GptLoginCallback | null,
  now: number,
): GptLoginCallback | null {
  if (!callback) return null;
  return callbackExpired(callback, now) ? null : callback;
}

/**
 * Whether `url` is this app's ChatGPT call-back: the configured scheme, host
 * `auth`, and a path under `/gpt/callback`. Case is ignored on scheme and path,
 * exactly as the Swift check does.
 */
export function isExpectedLoginCallback(url: string, scheme = DEFAULT_LOGIN_CALLBACK_SCHEME): boolean {
  const text = asTrimmedString(url);
  const expected = asTrimmedString(scheme) || DEFAULT_LOGIN_CALLBACK_SCHEME;
  if (!text) return false;
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/i.exec(text);
  if (!match) return false;
  const actualScheme = (match[1] ?? "").toLowerCase();
  const host = (match[2] ?? "").toLowerCase();
  const path = (match[3] ?? "").toLowerCase();
  return actualScheme === expected.toLowerCase() && host === CALLBACK_HOST && path.includes(CALLBACK_PATH);
}

/**
 * The call-back to complete, or a reason the link was not one. A link with the
 * wrong scheme or path is a normal deep link (a thread), not a failed sign-in.
 */
export function loginCallbackFrom(
  url: string,
  loginId: string,
  now: number,
  scheme = DEFAULT_LOGIN_CALLBACK_SCHEME,
): { ok: true; callback: GptLoginCallback } | { ok: false; reason: string } {
  if (!isExpectedLoginCallback(url, scheme)) {
    return { ok: false, reason: "That link is not a ChatGPT sign-in call-back." };
  }
  const id = asTrimmedString(loginId);
  if (!id) return { ok: false, reason: "Start the sign-in before opening the call-back link." };
  return { ok: true, callback: { loginId: id, callbackUrl: asTrimmedString(url), createdAt: now } };
}

/** The scheme the app claims, overridable by the host build. */
export function loginCallbackScheme(configured?: string | null): string {
  return asTrimmedString(configured) || DEFAULT_LOGIN_CALLBACK_SCHEME;
}
