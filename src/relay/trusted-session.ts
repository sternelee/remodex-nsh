// Trusted-session resolution over the relay's HTTP API.
//
// A phone that already paired reconnects without a fresh QR code: it asks the
// relay which live session belongs to its Mac, proving possession of its
// identity key by signing a length-prefixed transcript.

import { toBase64, randomId } from "../core/encoding";
import { isJsonObject, asNumber, asString } from "../core/json";
import { buildTrustedSessionResolveBytes, TRUSTED_SESSION_RESOLVE_SKEW_MS } from "../secure/protocol";
import { signBytes } from "../secure/keys";
import type { IdentityWithKey } from "../secure/keys";
import { buildTrustedResolveUrl } from "./url";

export interface TrustedResolveRequest {
  macDeviceId: string;
  phoneDeviceId: string;
  phoneIdentityPublicKey: string;
  timestamp: number;
  nonce: string;
  signature: string;
}

export interface TrustedResolveResult {
  ok: true;
  macDeviceId: string;
  macIdentityPublicKey: string;
  displayName: string;
  sessionId: string;
}

export interface HttpResponseLike {
  status: number;
  /** Parsed JSON body when available. */
  body: unknown;
}

export type HttpPost = (url: string, payload: unknown) => Promise<HttpResponseLike>;

export class RelayResolveError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "RelayResolveError";
    this.status = status;
    this.code = code;
  }
}

/** Builds the signed resolve request the relay expects. */
export function buildTrustedResolveRequest({
  macDeviceId,
  phoneDeviceId,
  identity,
  timestamp,
  nonce,
}: {
  macDeviceId: string;
  phoneDeviceId: string;
  identity: IdentityWithKey;
  timestamp: number;
  nonce?: string;
}): Promise<TrustedResolveRequest> {
  const requestNonce = nonce ?? randomId(16);
  const transcript = buildTrustedSessionResolveBytes({
    macDeviceId,
    phoneDeviceId,
    phoneIdentityPublicKey: identity.publicKeyB64,
    nonce: requestNonce,
    timestamp,
  });
  return signBytes(identity.privateKey, transcript).then((signatureBytes) => toBase64(signatureBytes)).then((signatureB64) => ({
    macDeviceId,
    phoneDeviceId,
    phoneIdentityPublicKey: identity.publicKeyB64,
    timestamp,
    nonce: requestNonce,
    signature: signatureB64,
  }));
}

/**
 * True when a clock is close enough to the relay's for resolve to be accepted.
 * Both arguments are Unix seconds; the relay's window is expressed in ms.
 */
export function isResolveTimestampFresh(timestampSeconds: number, nowSeconds: number): boolean {
  if (!Number.isFinite(timestampSeconds) || !Number.isFinite(nowSeconds)) return false;
  return Math.abs(nowSeconds - timestampSeconds) * 1000 <= TRUSTED_SESSION_RESOLVE_SKEW_MS;
}

function parseBody(body: unknown) {
  return isJsonObject(body) ? body : null;
}

/**
 * Calls the relay's `/v1/trusted/session/resolve` endpoint and maps its error
 * envelope onto a typed error.
 */
export async function resolveTrustedSession({
  relayUrl,
  macDeviceId,
  phoneDeviceId,
  identity,
  now,
  nonce,
  post,
}: {
  relayUrl: string;
  macDeviceId: string;
  phoneDeviceId: string;
  identity: IdentityWithKey;
  now: number;
  nonce?: string;
  post: HttpPost;
}): Promise<TrustedResolveResult> {
  const request = await buildTrustedResolveRequest({
    macDeviceId,
    phoneDeviceId,
    identity,
    timestamp: Math.floor(now / 1000),
    nonce,
  });
  const response = await post(buildTrustedResolveUrl(relayUrl), request);
  const body = parseBody(response.body);
  if (response.status >= 200 && response.status < 300 && body?.ok === true) {
    const sessionId = asString(body.sessionId);
    if (!sessionId) {
      throw new RelayResolveError(response.status, "invalid_response", "Relay returned no session id.");
    }
    return {
      ok: true,
      macDeviceId: asString(body.macDeviceId) || macDeviceId,
      macIdentityPublicKey: asString(body.macIdentityPublicKey),
      displayName: asString(body.displayName),
      sessionId,
    };
  }
  const code = asString(body?.error) || asString(body?.code) || "resolve_failed";
  const message = asString(body?.message) || `Relay rejected the resolve request (${response.status}).`;
  throw new RelayResolveError(response.status, code, message);
}

/** Decodes the numeric session timestamp carried by a QR payload. */
export function resolveExpirySeconds(value: unknown): number {
  const number = asNumber(value);
  if (number === null) return 0;
  // Pairing payloads carry either seconds or milliseconds; normalize to seconds.
  return number > 10_000_000_000 ? Math.floor(number / 1000) : Math.floor(number);
}

/** Convenience for tests and logs: base64 of the phone identity key. */
export function identityKeyFingerprint(publicKey: Uint8Array): string {
  return toBase64(publicKey);
}
