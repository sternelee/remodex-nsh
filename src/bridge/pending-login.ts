// Pending ChatGPT sign-in, mirrored from the Mac bridge's own memory.
//
// Codex owns the OAuth flow: `account/login/start` answers with a login id and a
// sign-in URL, the phone sends the user to that URL (or asks the Mac to open it),
// and the browser call-back comes back as `account/login/complete`. The bridge
// only has to remember the login that is in flight so it can answer
// `account/status/read` with `pending_login`, open the URL on the Mac, and clear
// the state once the flow settles. A login that Codex forgot ends after two
// minutes, so a crashed flow cannot keep the phone showing "sign-in in progress".

import { asTrimmedString, isJsonObject } from "../core/json";
import type { JsonObject } from "../core/json";

/** How long a recorded sign-in stays usable without any Codex activity. */
export const PENDING_LOGIN_TTL_MS = 2 * 60_000;

export interface PendingAuthLogin {
  loginId: string;
  authUrl: string;
  requestId: string | null;
  startedAt: number;
}

/** One decoded Codex frame, as the bridge already parses it. */
export interface CodexFrames {
  id?: string | number | null;
  method?: string;
  result?: unknown;
  params?: unknown;
  error?: unknown;
}

export interface PendingAuthLoginStore {
  /** Remembers the login Codex just started. */
  record(login: { loginId: string; authUrl: string; requestId?: string | null }): void;
  /** Forgets the login in flight, if any. */
  clear(): void;
  /** The login in flight, or null once it settled or expired. */
  snapshot(): PendingAuthLogin | null;
  isInFlight(): boolean;
  /** The sign-in URL to reopen, when one is known. */
  url(): string;
  /** Folds one Codex frame into the state; `forwardedMethod` is what the phone asked for. */
  observe(frame: CodexFrames, forwardedMethod?: string): void;
}

const SETTLING_METHODS = ["account/login/cancel", "account/logout"];

export function createPendingAuthLoginStore(options: {
  now?: () => number;
  ttlMs?: number;
} = {}): PendingAuthLoginStore {
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? PENDING_LOGIN_TTL_MS;
  let pending: PendingAuthLogin | null = null;

  function expired(login: PendingAuthLogin): boolean {
    return now() - login.startedAt > ttlMs;
  }

  function clear(): void {
    pending = null;
  }

  function snapshot(): PendingAuthLogin | null {
    if (pending && expired(pending)) clear();
    return pending;
  }

  function record(login: { loginId: string; authUrl: string; requestId?: string | null }): void {
    const loginId = asTrimmedString(login.loginId);
    const authUrl = asTrimmedString(login.authUrl);
    // Codex answers without a URL when the flow only needs the app, so a login
    // without both halves is not something the phone can drive.
    if (!loginId || !authUrl) {
      clear();
      return;
    }
    pending = {
      loginId,
      authUrl,
      requestId: asTrimmedString(login.requestId) || null,
      startedAt: now(),
    };
  }

  function observe(frame: CodexFrames, forwardedMethod?: string): void {
    const method = asTrimmedString(frame.method);
    const params = isJsonObject(frame.params) ? (frame.params as JsonObject) : null;

    if (method) {
      // `account/login/completed` closes the flow either way; `account/updated`
      // means the account changed underneath it, so the old id is stale.
      if (method === "account/login/completed" || method === "account/updated") {
        if (method === "account/login/completed" && params) {
          const completedId = asTrimmedString(params.loginId) || asTrimmedString(params.login_id);
          if (completedId && pending && completedId !== pending.loginId) return;
        }
        clear();
        return;
      }
      return;
    }

    if (frame.error !== undefined) {
      // A rejected start never produced a login; a rejected cancel/logout means
      // the flow is still on, so only the start reply clears it.
      if (forwardedMethod === "account/login/start") clear();
      return;
    }

    if (forwardedMethod === "account/login/start") {
      const result = isJsonObject(frame.result) ? (frame.result as JsonObject) : null;
      record({
        loginId: result ? asTrimmedString(result.loginId) || asTrimmedString(result.login_id) : "",
        authUrl: result ? asTrimmedString(result.authUrl) || asTrimmedString(result.auth_url) : "",
        requestId: frame.id === undefined || frame.id === null ? null : String(frame.id),
      });
      return;
    }

    if (forwardedMethod && SETTLING_METHODS.includes(forwardedMethod)) clear();
  }

  return {
    record,
    clear,
    snapshot,
    isInFlight: () => snapshot() !== null,
    url: () => snapshot()?.authUrl || "",
    observe,
  };
}
