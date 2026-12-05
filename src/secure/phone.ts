// iPhone-side secure handshake and channel.
//
// Mirrors the state machine in CodexMobile/Services/CodexService+SecureTransport
// and phodex-bridge/src/secure-transport.js: the phone signs the transcript with
// its Ed25519 identity, derives AES-256-GCM keys with X25519 + HKDF-SHA256 and
// then moves every app message through an encrypted envelope.

import { buildAesNonce, fromBase64, fromUtf8, randomBytes, toBase64 } from "../core/encoding";
import {
  buildClientAuthTranscript,
  buildTranscriptBytes,
  decodeNonce,
  encodeNonce,
  HANDSHAKE_MODE_QR_BOOTSTRAP,
  HANDSHAKE_MODE_TRUSTED_RECONNECT,
  hkdfInfoPrefix,
  normalizeNonEmptyString,
  SECURE_PROTOCOL_VERSION,
  SECURE_SENDER_IPHONE,
  SECURE_SENDER_MAC,
  secureError,
  transcriptSalt,
  type ClientAuth,
  type ClientHello,
  type EncryptedEnvelope,
  type HandshakeMode,
  type PairingPayload,
  type ResumeState,
  type SecureErrorCode,
  type ServerHello,
} from "./protocol";
import {
  deriveSharedSecret,
  generateEphemeralKeyPair,
  hkdfSha256,
  type EphemeralKeyPair,
  type IdentityWithKey,
  signBytes,
  verifySignature,
} from "./keys";

export class SecureTransportError extends Error {
  readonly code: SecureErrorCode;

  constructor(code: SecureErrorCode, message: string) {
    super(message);
    this.name = "SecureTransportError";
    this.code = code;
  }
}

export interface PhoneSessionKeys {
  phoneToMacKey: Uint8Array;
  macToPhoneKey: Uint8Array;
}

export interface PhoneHandshakeOptions {
  pairing: PairingPayload;
  identity: IdentityWithKey;
  phoneDeviceId: string;
  handshakeMode?: HandshakeMode;
  now?: number;
  clientNonce?: Uint8Array;
  ephemeral?: EphemeralKeyPair;
}

export interface PendingPhoneHandshake {
  clientHello: ClientHello;
  ephemeral: EphemeralKeyPair;
  clientNonce: Uint8Array;
  macDeviceId: string;
  macIdentityPublicKey: string;
  displayName: string;
  expiresAt: number;
  handshakeMode: HandshakeMode;
}

export function selectHandshakeMode(trusted: boolean): HandshakeMode {
  return trusted ? HANDSHAKE_MODE_TRUSTED_RECONNECT : HANDSHAKE_MODE_QR_BOOTSTRAP;
}

function requirePairing(pairing: PairingPayload): void {
  if (!normalizeNonEmptyString(pairing.sessionId)) throw new Error("pairing payload is missing a sessionId");
  if (!normalizeNonEmptyString(pairing.macDeviceId)) throw new Error("pairing payload is missing a macDeviceId");
  if (!normalizeNonEmptyString(pairing.macIdentityPublicKey)) {
    throw new Error("pairing payload is missing the Mac identity public key");
  }
}

export async function startPhoneHandshake(options: PhoneHandshakeOptions): Promise<PendingPhoneHandshake> {
  const { pairing, identity, phoneDeviceId } = options;
  requirePairing(pairing);
  if (!normalizeNonEmptyString(phoneDeviceId)) throw new Error("phoneDeviceId is required");

  const handshakeMode = options.handshakeMode ?? HANDSHAKE_MODE_QR_BOOTSTRAP;
  const clientNonce = options.clientNonce ?? randomBytes(32);
  const ephemeral = options.ephemeral ?? (await generateEphemeralKeyPair());

  const clientHello: ClientHello = {
    kind: "clientHello",
    protocolVersion: SECURE_PROTOCOL_VERSION,
    sessionId: pairing.sessionId,
    handshakeMode,
    phoneDeviceId,
    phoneIdentityPublicKey: identity.publicKeyB64,
    phoneEphemeralPublicKey: ephemeral.publicKeyB64,
    clientNonce: encodeNonce(clientNonce),
  };

  return {
    clientHello,
    ephemeral,
    clientNonce,
    macDeviceId: pairing.macDeviceId,
    macIdentityPublicKey: pairing.macIdentityPublicKey,
    displayName: pairing.displayName || "",
    expiresAt: handshakeMode === HANDSHAKE_MODE_QR_BOOTSTRAP
      ? Number(pairing.expiresAt) || 0
      : 0,
    handshakeMode,
  };
}

export interface CompletedPhoneHandshake {
  clientAuth: ClientAuth;
  keys: PhoneSessionKeys;
  sessionId: string;
  keyEpoch: number;
  macDeviceId: string;
  bridgeReplayEpoch: string;
  displayName: string;
  handshakeMode: HandshakeMode;
  transcriptBytes: Uint8Array;
}

/**
 * The phone announces its outbound cursor right after `secureReady`.
 *
 * The bridge buffers live payloads until this arrives, so the iPhone always
 * says which bridge-outbound sequence it already applied (0 after a fresh
 * pairing, the last applied seq after a reconnect).
 */
export function buildResumeState(
  completed: Pick<CompletedPhoneHandshake, "sessionId" | "keyEpoch" | "bridgeReplayEpoch">,
  lastAppliedBridgeOutboundSeq = 0,
): ResumeState {
  return {
    kind: "resumeState",
    sessionId: completed.sessionId,
    keyEpoch: completed.keyEpoch,
    lastAppliedBridgeOutboundSeq,
    bridgeReplayEpoch: completed.bridgeReplayEpoch,
  };
}

export async function finishPhoneHandshake(
  pending: PendingPhoneHandshake,
  serverHello: ServerHello,
  identity: IdentityWithKey,
  now: number,
): Promise<CompletedPhoneHandshake> {
  if (serverHello.kind !== "serverHello") throw new SecureTransportError("update_required", "Expected a serverHello message.");
  if (Number(serverHello.protocolVersion) !== SECURE_PROTOCOL_VERSION) {
    throw new SecureTransportError("update_required", "The bridge is running an incompatible secure transport version.");
  }
  if (serverHello.sessionId !== pending.clientHello.sessionId) {
    throw new SecureTransportError("update_required", "The bridge answered for a different relay session.");
  }
  if (serverHello.handshakeMode !== pending.handshakeMode) {
    throw new SecureTransportError("invalid_handshake_mode", "The bridge answered with a different handshake mode.");
  }
  const echoedNonce = decodeNonce(serverHello.clientNonce);
  if (!echoedNonce || toBase64(echoedNonce) !== toBase64(pending.clientNonce)) {
    throw new SecureTransportError("invalid_client_nonce", "The bridge did not echo the iPhone nonce.");
  }
  const keyEpoch = Number(serverHello.keyEpoch);
  if (!Number.isInteger(keyEpoch) || keyEpoch <= 0) {
    throw new SecureTransportError("invalid_client_auth", "The bridge sent an invalid secure key epoch.");
  }
  if (pending.handshakeMode === HANDSHAKE_MODE_QR_BOOTSTRAP && now >= pending.expiresAt) {
    throw new SecureTransportError("pairing_expired", "The pairing QR code expired before the handshake finished.");
  }
  const serverNonce = decodeNonce(serverHello.serverNonce);
  if (!serverNonce) throw new SecureTransportError("invalid_client_nonce", "The bridge nonce could not be decoded.");

  const transcriptBytes = buildTranscriptBytes({
    sessionId: pending.clientHello.sessionId,
    protocolVersion: SECURE_PROTOCOL_VERSION,
    handshakeMode: pending.handshakeMode,
    keyEpoch,
    macDeviceId: pending.macDeviceId,
    phoneDeviceId: pending.clientHello.phoneDeviceId,
    macIdentityPublicKey: pending.macIdentityPublicKey,
    phoneIdentityPublicKey: identity.publicKeyB64,
    macEphemeralPublicKey: serverHello.macEphemeralPublicKey,
    phoneEphemeralPublicKey: pending.ephemeral.publicKeyB64,
    clientNonce: encodeNonce(pending.clientNonce),
    serverNonce: encodeNonce(serverNonce),
    expiresAtForTranscript: pending.handshakeMode === HANDSHAKE_MODE_QR_BOOTSTRAP ? pending.expiresAt : 0,
  });

  const macIdentityKey = normalizeNonEmptyString(serverHello.macIdentityPublicKey) || pending.macIdentityPublicKey;
  if (macIdentityKey !== pending.macIdentityPublicKey) {
    throw new SecureTransportError("phone_identity_changed", "The bridge identity does not match the paired Mac.");
  }
  const signatureOk = await verifySignature(macIdentityKey, serverHello.macSignature || "", transcriptBytes);
  if (!signatureOk) {
    throw new SecureTransportError("invalid_phone_signature", "The bridge signature could not be verified.");
  }

  const sharedSecret = await deriveSharedSecret(pending.ephemeral.privateKey, serverHello.macEphemeralPublicKey);
  const keys = await deriveSessionKeys({
    sharedSecret,
    transcriptBytes,
    sessionId: pending.clientHello.sessionId,
    macDeviceId: pending.macDeviceId,
    phoneDeviceId: pending.clientHello.phoneDeviceId,
    keyEpoch,
  });

  const phoneSignature = await signBytes(identity.privateKey, buildClientAuthTranscript(transcriptBytes));
  const clientAuth: ClientAuth = {
    kind: "clientAuth",
    sessionId: pending.clientHello.sessionId,
    phoneDeviceId: pending.clientHello.phoneDeviceId,
    keyEpoch,
    phoneSignature: toBase64(phoneSignature),
  };

  return {
    clientAuth,
    keys,
    sessionId: pending.clientHello.sessionId,
    keyEpoch,
    macDeviceId: pending.macDeviceId,
    bridgeReplayEpoch: normalizeNonEmptyString(serverHello.bridgeReplayEpoch),
    displayName: normalizeNonEmptyString(serverHello.displayName) || pending.displayName,
    handshakeMode: pending.handshakeMode,
    transcriptBytes,
  };
}

export async function deriveSessionKeys(input: {
  sharedSecret: Uint8Array;
  transcriptBytes: Uint8Array;
  sessionId: string;
  macDeviceId: string;
  phoneDeviceId: string;
  keyEpoch: number;
}): Promise<PhoneSessionKeys> {
  const salt = transcriptSalt(input.transcriptBytes);
  const infoPrefix = hkdfInfoPrefix({
    sessionId: input.sessionId,
    macDeviceId: input.macDeviceId,
    phoneDeviceId: input.phoneDeviceId,
    keyEpoch: input.keyEpoch,
  });
  const phoneToMacKey = await hkdfSha256(input.sharedSecret, salt, `${infoPrefix}|phoneToMac`, 32);
  const macToPhoneKey = await hkdfSha256(input.sharedSecret, salt, `${infoPrefix}|macToPhone`, 32);
  return { phoneToMacKey, macToPhoneKey };
}

export interface DecryptedPayload {
  payloadText: string;
  bridgeOutboundSeq?: number;
}

export interface SecureChannel {
  readonly sessionId: string;
  readonly keyEpoch: number;
  readonly nextOutboundCounter: number;
  readonly lastInboundCounter: number;
  encryptText(text: string): Promise<EncryptedEnvelope>;
  decryptEnvelope(envelope: EncryptedEnvelope): Promise<DecryptedPayload>;
  /** Decrypts without consuming state; used by dry-run diagnostics. */
  peekDecrypt(envelope: EncryptedEnvelope): Promise<DecryptedPayload | null>;
}

async function aesGcmEncrypt(
  keyBytes: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
): Promise<{ ciphertext: Uint8Array; tag: Uint8Array }> {
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, key, plaintext));
  return {
    ciphertext: sealed.subarray(0, sealed.length - 16),
    tag: sealed.subarray(sealed.length - 16),
  };
}

async function aesGcmDecrypt(
  keyBytes: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  tag: Uint8Array,
): Promise<Uint8Array | null> {
  try {
    const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
    const sealed = new Uint8Array(ciphertext.length + tag.length);
    sealed.set(ciphertext, 0);
    sealed.set(tag, ciphertext.length);
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, key, sealed));
  } catch {
    return null;
  }
}

export function createPhoneChannel(completed: CompletedPhoneHandshake): SecureChannel {
  let nextOutboundCounter = 0;
  let lastInboundCounter = -1;

  const channel: SecureChannel = {
    get sessionId() {
      return completed.sessionId;
    },
    get keyEpoch() {
      return completed.keyEpoch;
    },
    get nextOutboundCounter() {
      return nextOutboundCounter;
    },
    get lastInboundCounter() {
      return lastInboundCounter;
    },
    async encryptText(text: string) {
      const counter = nextOutboundCounter;
      nextOutboundCounter += 1;
      const nonce = buildAesNonce(2, counter);
      const { ciphertext, tag } = await aesGcmEncrypt(
        completed.keys.phoneToMacKey,
        nonce,
        new TextEncoder().encode(JSON.stringify({ payloadText: text })),
      );
      return {
        kind: "encryptedEnvelope",
        v: 2,
        sessionId: completed.sessionId,
        keyEpoch: completed.keyEpoch,
        sender: SECURE_SENDER_IPHONE,
        counter,
        ciphertext: toBase64(ciphertext),
        tag: toBase64(tag),
      };
    },
    async decryptEnvelope(envelope: EncryptedEnvelope) {
      const decrypted = await channel.peekDecrypt(envelope);
      if (!decrypted) throw new SecureTransportError("decrypt_failed", "The bridge payload could not be decrypted.");
      const counter = Number(envelope.counter);
      if (counter <= lastInboundCounter) {
        throw new SecureTransportError("invalid_envelope", "The bridge replayed an old secure envelope.");
      }
      lastInboundCounter = counter;
      return decrypted;
    },
    async peekDecrypt(envelope: EncryptedEnvelope) {
      if (envelope.kind !== "encryptedEnvelope") return null;
      if (envelope.sender !== SECURE_SENDER_MAC) return null;
      if (Number(envelope.keyEpoch) !== completed.keyEpoch) return null;
      if (envelope.sessionId !== completed.sessionId) return null;
      const counter = Number(envelope.counter);
      if (!Number.isInteger(counter) || counter < 0) return null;
      const plaintext = await aesGcmDecrypt(
        completed.keys.macToPhoneKey,
        buildAesNonce(1, counter),
        fromBase64(envelope.ciphertext),
        fromBase64(envelope.tag),
      );
      if (!plaintext) return null;
      const parsed = safeParseObject(fromUtf8(plaintext));
      const payloadText = normalizeNonEmptyString((parsed as { payloadText?: unknown } | null)?.payloadText);
      if (!payloadText) return null;
      const seq = Number((parsed as { bridgeOutboundSeq?: unknown } | null)?.bridgeOutboundSeq);
      return {
        payloadText,
        ...(Number.isFinite(seq) ? { bridgeOutboundSeq: seq } : {}),
      };
    },
  };
  return channel;
}

export function safeParseObject(value: string): unknown {
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    return null;
  } catch {
    return null;
  }
}

export function ensureSecureReady(sessionId: string, keyEpoch: number, message: { kind?: string; sessionId?: string; keyEpoch?: number }) {
  if (message.kind !== "secureReady") {
    throw new SecureTransportError("unexpected_client_auth", "The bridge did not confirm the secure channel.");
  }
  if (message.sessionId !== sessionId || Number(message.keyEpoch) !== keyEpoch) {
    throw new SecureTransportError("invalid_client_auth", "The bridge confirmed a different secure session.");
  }
}

export function secureErrorMessage(error: unknown): string {
  if (error instanceof SecureTransportError) return error.message;
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return "Secure connection failed.";
}

export { secureError };
