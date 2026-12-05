// Relay URL and session-id handling shared by the bridge, the phone and tests.

export type RelayRole = "mac" | "iphone" | "android";

export const RELAY_SOCKET_PATH_PREFIX = "/relay/";
export const TRUSTED_RESOLVE_PATH = "/v1/trusted/session/resolve";
export const PAIRING_CODE_RESOLVE_PATH = "/v1/pairing/code/resolve";

export interface RelayEndpoints {
  /** `https://host[:port][/base]` — used for HTTP calls. */
  httpBase: string;
  /** `wss://host[:port][/base]` — used for the WebSocket path. */
  socketBase: string;
}

/**
 * Normalizes any relay URL shape (`http`, `https`, `ws`, `wss`, with or without
 * a trailing slash) into the two bases the bridge needs.
 */
export function parseRelayEndpoints(rawUrl: string): RelayEndpoints {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) {
    throw new Error("Relay URL is empty.");
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `wss://${trimmed}`;
  const withoutTrailingSlash = withScheme.replace(/\/+$/, "");
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(withoutTrailingSlash);
  if (!schemeMatch) {
    throw new Error(`Relay URL is not usable: ${rawUrl}`);
  }
  const scheme = schemeMatch[1].toLowerCase();
  if (scheme !== "http" && scheme !== "https" && scheme !== "ws" && scheme !== "wss") {
    throw new Error(`Relay URL must use http(s) or ws(s): ${rawUrl}`);
  }
  const secure = scheme === "https" || scheme === "wss";
  const rest = withoutTrailingSlash.slice(schemeMatch[0].length);
  return {
    httpBase: `${secure ? "https" : "http"}://${rest}`,
    socketBase: `${secure ? "wss" : "ws"}://${rest}`,
  };
}

/** Builds the WebSocket URL a client connects to for one relay session. */
export function buildRelaySocketUrl(relayUrl: string, sessionId: string, role: RelayRole): string {
  const endpoints = parseRelayEndpoints(relayUrl);
  const encodedSession = encodeURIComponent(sessionId);
  return `${endpoints.socketBase}${RELAY_SOCKET_PATH_PREFIX}${encodedSession}?role=${role}`;
}

/** Builds the trusted-session resolve URL. */
export function buildTrustedResolveUrl(relayUrl: string): string {
  return `${parseRelayEndpoints(relayUrl).httpBase}${TRUSTED_RESOLVE_PATH}`;
}

/** Builds the short pairing-code resolve URL. */
export function buildPairingCodeResolveUrl(relayUrl: string): string {
  return `${parseRelayEndpoints(relayUrl).httpBase}${PAIRING_CODE_RESOLVE_PATH}`;
}

const SESSION_ID_PATTERN = /^[\w.~-]{1,128}$/;

/** Relay session ids are opaque but path-safe. */
export function isValidRelaySessionId(sessionId: string): boolean {
  return SESSION_ID_PATTERN.test(sessionId);
}

/** Short pairing codes are upper-case alphanumerics, 8–12 characters. */
export function normalizeShortPairingCode(value: unknown): string {
  if (typeof value !== "string") return "";
  const compact = value.replace(/[\s-]+/g, "").toUpperCase();
  if (compact.length < 8 || compact.length > 12) return "";
  return /^[A-Z0-9]+$/.test(compact) ? compact : "";
}

/** Groups a pairing code for display: `ABCD-EFGH`. */
export function formatPairingCode(code: string): string {
  const normalized = normalizeShortPairingCode(code);
  if (!normalized) return "";
  return normalized.replace(/(.{4})(?=.)/g, "$1-");
}

/** Close codes the relay uses, mirrored so both ends agree on recovery paths. */
export const RELAY_CLOSE_CODE = {
  missingSessionOrRole: 4000,
  macReplaced: 4001,
  sessionUnavailable: 4002,
  iphoneReplaced: 4003,
  macAbsenceBufferFull: 4004,
} as const;

export type RelayCloseReason =
  | "mac_replaced"
  | "session_unavailable"
  | "phone_replaced"
  | "mac_absence_buffer_full"
  | "closed"
  | "transport_error";

/** Classifies a relay close code into the recovery decision the client makes. */
export function classifyRelayClose(closeCode: number | null): RelayCloseReason {
  switch (closeCode) {
    case RELAY_CLOSE_CODE.macReplaced:
      return "mac_replaced";
    case RELAY_CLOSE_CODE.sessionUnavailable:
      return "session_unavailable";
    case RELAY_CLOSE_CODE.iphoneReplaced:
      return "phone_replaced";
    case RELAY_CLOSE_CODE.macAbsenceBufferFull:
      return "mac_absence_buffer_full";
    default:
      return closeCode === null ? "closed" : "transport_error";
  }
}

/** True when the client should retry the connection after this close. */
export function shouldReconnectAfterClose(reason: RelayCloseReason): boolean {
  return reason === "mac_replaced"
    || reason === "transport_error"
    || reason === "mac_absence_buffer_full"
    || reason === "closed";
}
