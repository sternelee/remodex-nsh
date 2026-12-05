// Wire protocol definitions for the Remodex secure transport.
//
// Byte-for-byte compatible with phodex-bridge/src/secure-transport.js:
// transcript fields, length prefixes, HKDF labels and AES-GCM nonces must stay
// identical or a paired iPhone cannot talk to this bridge.

import {
  concatBytes,
  fromBase64,
  lengthPrefixed,
  lengthPrefixedUtf8,
  sha256,
  toBase64,
  utf8,
} from "../core/encoding";

export const PAIRING_QR_VERSION = 2;
export const SECURE_PROTOCOL_VERSION = 2;
export const HANDSHAKE_TAG = "remodex-e2ee-v1";
export const CLIENT_AUTH_LABEL = "client-auth";
export const HANDSHAKE_MODE_QR_BOOTSTRAP = "qr_bootstrap";
export const HANDSHAKE_MODE_TRUSTED_RECONNECT = "trusted_reconnect";
export const SECURE_SENDER_MAC = "mac";
export const SECURE_SENDER_IPHONE = "iphone";
export const MAX_PAIRING_AGE_MS = 5 * 60 * 1000;
export const MAX_BRIDGE_OUTBOUND_MESSAGES = 500;
export const MAX_BRIDGE_OUTBOUND_BYTES = 10 * 1024 * 1024;
export const TRUSTED_SESSION_RESOLVE_TAG = "remodex-trusted-session-resolve-v1";
export const TRUSTED_SESSION_RESOLVE_SKEW_MS = 90_000;
export const SECURE_KEY_EPOCH_START = 1;

export type HandshakeMode = typeof HANDSHAKE_MODE_QR_BOOTSTRAP | typeof HANDSHAKE_MODE_TRUSTED_RECONNECT;
export type SecureSender = typeof SECURE_SENDER_MAC | typeof SECURE_SENDER_IPHONE;

export type SecureErrorCode =
  | "update_required"
  | "invalid_client_hello"
  | "invalid_handshake_mode"
  | "pairing_expired"
  | "phone_not_trusted"
  | "phone_identity_changed"
  | "invalid_client_nonce"
  | "unexpected_client_auth"
  | "invalid_client_auth"
  | "invalid_phone_signature"
  | "invalid_phone_ephemeral_key"
  | "secure_channel_unavailable"
  | "invalid_envelope"
  | "decrypt_failed"
  | "invalid_payload";

export interface PairingPayload {
  v: number;
  relay: string;
  sessionId: string;
  macDeviceId: string;
  macIdentityPublicKey: string;
  expiresAt: number;
  displayName: string;
}

export interface ClientHello {
  kind: "clientHello";
  protocolVersion: number;
  sessionId: string;
  handshakeMode: HandshakeMode;
  phoneDeviceId: string;
  phoneIdentityPublicKey: string;
  phoneEphemeralPublicKey: string;
  clientNonce: string;
}

export interface ServerHello {
  kind: "serverHello";
  protocolVersion: number;
  sessionId: string;
  handshakeMode: HandshakeMode;
  macDeviceId: string;
  macIdentityPublicKey: string;
  macEphemeralPublicKey: string;
  serverNonce: string;
  keyEpoch: number;
  bridgeReplayEpoch: string;
  expiresAtForTranscript: number;
  macSignature: string;
  clientNonce: string;
  displayName: string;
}

export interface ClientAuth {
  kind: "clientAuth";
  sessionId: string;
  phoneDeviceId: string;
  keyEpoch: number;
  phoneSignature: string;
}

export interface SecureReady {
  kind: "secureReady";
  sessionId: string;
  keyEpoch: number;
  macDeviceId: string;
}

export interface ResumeState {
  kind: "resumeState";
  sessionId: string;
  keyEpoch: number;
  lastAppliedBridgeOutboundSeq: number;
  bridgeReplayEpoch: string;
}

export interface EncryptedEnvelope {
  kind: "encryptedEnvelope";
  v: number;
  sessionId: string;
  keyEpoch: number;
  sender: SecureSender;
  counter: number;
  ciphertext: string;
  tag: string;
}

export interface SecureError {
  kind: "secureError";
  code: SecureErrorCode;
  message: string;
}

export type SecureControlMessage = ClientHello | ServerHello | ClientAuth | SecureReady | ResumeState | SecureError;

export interface TranscriptInputs {
  sessionId: string;
  protocolVersion: number;
  handshakeMode: HandshakeMode;
  keyEpoch: number;
  macDeviceId: string;
  phoneDeviceId: string;
  macIdentityPublicKey: string;
  phoneIdentityPublicKey: string;
  macEphemeralPublicKey: string;
  phoneEphemeralPublicKey: string;
  clientNonce: string;
  serverNonce: string;
  expiresAtForTranscript: number;
}

export function buildTranscriptBytes(input: TranscriptInputs): Uint8Array {
  return concatBytes(
    lengthPrefixedUtf8(HANDSHAKE_TAG),
    lengthPrefixedUtf8(input.sessionId),
    lengthPrefixedUtf8(String(input.protocolVersion)),
    lengthPrefixedUtf8(input.handshakeMode),
    lengthPrefixedUtf8(String(input.keyEpoch)),
    lengthPrefixedUtf8(input.macDeviceId),
    lengthPrefixedUtf8(input.phoneDeviceId),
    lengthPrefixed(fromBase64(input.macIdentityPublicKey)),
    lengthPrefixed(fromBase64(input.phoneIdentityPublicKey)),
    lengthPrefixed(fromBase64(input.macEphemeralPublicKey)),
    lengthPrefixed(fromBase64(input.phoneEphemeralPublicKey)),
    lengthPrefixed(fromBase64(input.clientNonce)),
    lengthPrefixed(fromBase64(input.serverNonce)),
    lengthPrefixedUtf8(String(input.expiresAtForTranscript)),
  );
}

export function buildClientAuthTranscript(transcriptBytes: Uint8Array): Uint8Array {
  return concatBytes(transcriptBytes, lengthPrefixedUtf8(CLIENT_AUTH_LABEL));
}

export function transcriptSalt(transcriptBytes: Uint8Array): Uint8Array {
  return sha256(transcriptBytes);
}

export function hkdfInfoPrefix(input: {
  sessionId: string;
  macDeviceId: string;
  phoneDeviceId: string;
  keyEpoch: number;
}): string {
  return [
    HANDSHAKE_TAG,
    input.sessionId,
    input.macDeviceId,
    input.phoneDeviceId,
    String(input.keyEpoch),
  ].join("|");
}

export function buildTrustedSessionResolveBytes(input: {
  macDeviceId: string;
  phoneDeviceId: string;
  phoneIdentityPublicKey: string;
  nonce: string;
  timestamp: number;
}): Uint8Array {
  return concatBytes(
    lengthPrefixedUtf8(TRUSTED_SESSION_RESOLVE_TAG),
    lengthPrefixedUtf8(input.macDeviceId),
    lengthPrefixedUtf8(input.phoneDeviceId),
    lengthPrefixed(fromBase64(input.phoneIdentityPublicKey)),
    lengthPrefixedUtf8(input.nonce),
    lengthPrefixedUtf8(String(input.timestamp)),
  );
}

export function createSecureError(code: SecureErrorCode, message: string): SecureError {
  return { kind: "secureError", code, message };
}

export const SECURE_ERROR_MESSAGES: Record<SecureErrorCode, string> = {
  update_required: "The bridge and iPhone are not using the same secure transport version.",
  invalid_client_hello: "The iPhone handshake is missing required secure fields.",
  invalid_handshake_mode: "The iPhone requested an unknown secure pairing mode.",
  pairing_expired: "The pairing QR code has expired. Generate a new QR code from the bridge.",
  phone_not_trusted: "This iPhone is not trusted by the current bridge session. Scan a fresh QR code to pair again.",
  phone_identity_changed: "The trusted iPhone identity does not match this reconnect attempt.",
  invalid_client_nonce: "The iPhone secure nonce could not be decoded.",
  unexpected_client_auth: "The bridge did not have a pending secure handshake to finalize.",
  invalid_client_auth: "The secure client authentication payload was invalid.",
  invalid_phone_signature: "The iPhone secure signature could not be verified.",
  invalid_phone_ephemeral_key: "The iPhone secure key could not be used. Try connecting again.",
  secure_channel_unavailable: "The secure channel is not ready yet on the bridge.",
  invalid_envelope: "The bridge rejected an invalid or replayed secure envelope.",
  decrypt_failed: "The bridge could not decrypt the iPhone secure payload.",
  invalid_payload: "The secure payload did not contain a usable application message.",
};

export function secureError(code: SecureErrorCode): SecureError {
  return createSecureError(code, SECURE_ERROR_MESSAGES[code]);
}

export function normalizeNonEmptyString(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

export interface ParsedEnvelopePayload {
  bridgeOutboundSeq?: number;
  payloadText: string;
}

export function buildEncryptedEnvelopePayload(payload: ParsedEnvelopePayload): string {
  return JSON.stringify(payload);
}

export function encodeNonce(bytes: Uint8Array): string {
  return toBase64(bytes);
}

export function decodeNonce(value: unknown): Uint8Array | null {
  const normalized = normalizeNonEmptyString(value);
  if (!normalized) return null;
  try {
    const bytes = fromBase64(normalized);
    return bytes.length > 0 ? bytes : null;
  } catch {
    return null;
  }
}

export function describeSecureError(error: SecureError | null | undefined): string {
  if (!error) return "";
  return `${error.code}: ${error.message}`;
}

export function isPairingPayload(value: unknown): value is PairingPayload {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PairingPayload>;
  return (
    typeof candidate.relay === "string"
    && typeof candidate.sessionId === "string"
    && typeof candidate.macDeviceId === "string"
    && typeof candidate.macIdentityPublicKey === "string"
  );
}

export function pairingExpired(payload: PairingPayload, now: number): boolean {
  return Number.isFinite(payload.expiresAt) && now >= payload.expiresAt;
}

export function encodePairingPayload(payload: PairingPayload): string {
  return JSON.stringify(payload);
}

export function parsePairingPayload(raw: string): PairingPayload | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPairingPayload(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function utf8Size(value: string): number {
  return utf8(value).length;
}
