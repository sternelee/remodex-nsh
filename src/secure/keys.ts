// Key material for the end-to-end encrypted channel.
//
// Remodex keys are Curve25519 keys exchanged as base64-encoded raw 32-byte
// public keys. The bridge (Node) derived them from JWK values; nsh derives the
// same key material through WebCrypto, so identity keys are persisted as JWK
// and ephemeral keys never leave the process.

import { fromBase64, fromUtf8, randomBytes, toBase64, utf8 } from "../core/encoding";

export type KeyKind = "identity" | "ephemeral";

/** WebCrypto key handles. The runtime only declares `CryptoKey` as a value. */
export type WebCryptoKey = import("@nsh/llrt-types/crypto").webcrypto.CryptoKey;
export type WebCryptoKeyPair = import("@nsh/llrt-types/crypto").webcrypto.CryptoKeyPair;

export interface StoredKeyPair {
  kind: KeyKind;
  /** base64url JWK "d" (private scalar). */
  d: string;
  /** base64url JWK "x" (public key). */
  x: string;
}

export interface Identity {
  deviceId: string;
  /** base64 raw 32-byte Ed25519 public key, the handshake wire format. */
  publicKeyB64: string;
  /** base64url JWK x component. */
  publicKeyJwkX: string;
}

export interface IdentityWithKey extends Identity {
  privateKey: WebCryptoKey;
}

export interface EphemeralKeyPair {
  /** base64 raw 32-byte X25519 public key. */
  publicKeyB64: string;
  privateKey: WebCryptoKey;
}

const ED25519 = { name: "Ed25519" } as const;
const X25519 = { name: "X25519" } as const;

function base64UrlToBytes(value: string): Uint8Array {
  return fromBase64(value.replace(/-/g, "+").replace(/_/g, "/"));
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function generateIdentityKeyPair(): Promise<{
  identity: Identity;
  stored: StoredKeyPair;
}> {
  const pair = (await crypto.subtle.generateKey(ED25519, true, ["sign", "verify"])) as WebCryptoKeyPair;
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const rawPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  if (!privateJwk.d || !publicJwk.x) throw new Error("identity key export failed");
  return {
    identity: {
      deviceId: generateDeviceId(),
      publicKeyB64: toBase64(rawPublic),
      publicKeyJwkX: publicJwk.x,
    },
    stored: { kind: "identity", d: privateJwk.d, x: publicJwk.x },
  };
}

/** Opaque device id in the same shape the iPhone expects (`dev_<hex>`). */
export function generateDeviceId(): string {
  const bytes = randomBytes(8);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return `dev_${hex}`;
}

/** Generates an identity and imports the private key in one step. */
export async function generateDeviceIdentity(deviceId?: string): Promise<{
  identity: IdentityWithKey;
  stored: StoredKeyPair;
}> {
  const generated = await generateIdentityKeyPair();
  const id = typeof deviceId === "string" && deviceId.trim() ? deviceId.trim() : generated.identity.deviceId;
  const identity = await importIdentity(generated.stored, id);
  return { identity, stored: generated.stored };
}

export async function importIdentity(stored: StoredKeyPair, deviceId: string): Promise<IdentityWithKey> {
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: stored.x, d: stored.d },
    ED25519,
    false,
    ["sign"],
  );
  return {
    deviceId,
    publicKeyB64: toBase64(base64UrlToBytes(stored.x)),
    publicKeyJwkX: stored.x,
    privateKey,
  };
}

export async function importPeerIdentity(publicKeyB64: string): Promise<WebCryptoKey> {
  return crypto.subtle.importKey("raw", fromBase64(publicKeyB64), ED25519, false, ["verify"]);
}

export async function signBytes(privateKey: WebCryptoKey, bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign(ED25519, privateKey, bytes));
}

export async function verifySignature(
  publicKeyB64: string,
  signatureB64: string,
  bytes: Uint8Array,
): Promise<boolean> {
  try {
    const key = await importPeerIdentity(publicKeyB64);
    return await crypto.subtle.verify(ED25519, key, fromBase64(signatureB64), bytes);
  } catch {
    return false;
  }
}

export async function generateEphemeralKeyPair(): Promise<EphemeralKeyPair> {
  const pair = (await crypto.subtle.generateKey(X25519, true, ["deriveBits"])) as WebCryptoKeyPair;
  const rawPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { publicKeyB64: toBase64(rawPublic), privateKey: pair.privateKey };
}

export async function exportEphemeralSecret(pair: EphemeralKeyPair): Promise<StoredKeyPair> {
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (!jwk.d || !jwk.x) throw new Error("ephemeral key export failed");
  return { kind: "ephemeral", d: jwk.d, x: jwk.x };
}

export async function importEphemeralSecret(stored: StoredKeyPair): Promise<EphemeralKeyPair> {
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "X25519", x: stored.x, d: stored.d },
    X25519,
    false,
    ["deriveBits"],
  );
  return { publicKeyB64: toBase64(base64UrlToBytes(stored.x)), privateKey };
}

export async function deriveSharedSecret(
  privateKey: WebCryptoKey,
  peerPublicKeyB64: string,
): Promise<Uint8Array> {
  const peer = await crypto.subtle.importKey("raw", fromBase64(peerPublicKeyB64), X25519, false, []);
  const bits = await crypto.subtle.deriveBits({ name: "X25519", public: peer }, privateKey, 256);
  return new Uint8Array(bits);
}

export async function hkdfSha256(
  sharedSecret: Uint8Array,
  salt: Uint8Array,
  info: string,
  length = 32,
): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info: utf8(info) },
    base,
    length * 8,
  );
  return new Uint8Array(bits);
}

export function toBase64Url(bytes: Uint8Array): string {
  return bytesToBase64Url(bytes);
}

export function fingerprint(publicKeyB64: string): string {
  const raw = fromBase64(publicKeyB64);
  let hash = 0;
  for (const byte of raw) hash = (hash * 31 + byte) >>> 0;
  const hex = hash.toString(16).padStart(8, "0");
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}`.toUpperCase();
}

export function describeKey(publicKeyB64: string): string {
  return `${publicKeyB64.slice(0, 8)}…${publicKeyB64.slice(-4)} (${fingerprint(publicKeyB64)})`;
}

export function utf8Bytes(value: string): Uint8Array {
  return utf8(value);
}

export function textFromBytes(bytes: Uint8Array): string {
  return fromUtf8(bytes);
}
