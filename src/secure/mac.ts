// Mac (bridge) side of the secure transport.
//
// The bridge owns the pairing QR payload, verifies iPhone identities, keeps the
// trusted-phone map, derives the same AES keys as the phone and buffers
// outbound application messages for replay after a reconnect. This module is
// transport agnostic: callers hand it raw wire strings and get raw wire strings
// back, so it can be driven by the relay WebSocket adapter, by a test harness or
// by a local loopback.

import { fromBase64, fromUtf8, randomBytes, toBase64, toHex } from "../core/encoding";
import { getSecureBackend } from "./backend";
import {
  buildClientAuthTranscript,
  buildTranscriptBytes,
  decodeNonce,
  encodeNonce,
  HANDSHAKE_MODE_QR_BOOTSTRAP,
  HANDSHAKE_MODE_TRUSTED_RECONNECT,
  MAX_PAIRING_AGE_MS,
  normalizeNonEmptyString,
  PAIRING_QR_VERSION,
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
  type SecureError,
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
import { deriveSessionKeys, safeParseObject } from "./phone";
import { OutboundReplayBuffer, type ReplayFrame } from "./replay";

export interface TrustedPhoneStore {
  get(phoneDeviceId: string): string | undefined;
  remember(phoneDeviceId: string, publicKey: string): void;
  /** Drops a pairing; a revoked phone has to scan a new code to get back in. */
  forget(phoneDeviceId: string): void;
  all(): Record<string, string>;
}

export class MemoryTrustedPhoneStore implements TrustedPhoneStore {
  private readonly phones: Map<string, string>;

  constructor(initial: Record<string, string> = {}) {
    this.phones = new Map(Object.entries(initial).filter(([, key]) => Boolean(key)));
  }

  get(phoneDeviceId: string): string | undefined {
    return this.phones.get(phoneDeviceId);
  }

  forget(phoneDeviceId: string): void {
    this.phones.delete(phoneDeviceId);
  }

  remember(phoneDeviceId: string, publicKey: string): void {
    this.phones.set(phoneDeviceId, publicKey);
  }

  all(): Record<string, string> {
    return Object.fromEntries(this.phones);
  }
}

export interface MacTransportOptions {
  sessionId: string;
  macDeviceId: string;
  identity: IdentityWithKey;
  displayName?: string;
  relayUrl?: string;
  now?: () => number;
  pairingExpiresAt?: number;
  trustedPhones?: TrustedPhoneStore;
  replayEpoch?: string;
  onTrustedPhoneUpdate?: (phoneDeviceId: string, publicKey: string) => void;
  onSessionReady?: (info: { phoneDeviceId: string; handshakeMode: HandshakeMode; keyEpoch: number }) => void;
}

export interface InboundResult {
  handled: boolean;
  replies: string[];
  applicationMessages: { text: string; bridgeOutboundSeq?: number }[];
}

interface PendingHandshake {
  sessionId: string;
  handshakeMode: HandshakeMode;
  keyEpoch: number;
  phoneDeviceId: string;
  phoneIdentityPublicKey: string;
  phoneEphemeralPublicKey: string;
  ephemeral: EphemeralKeyPair;
  transcriptBytes: Uint8Array;
  expiresAtForTranscript: number;
}

interface ActiveSession {
  sessionId: string;
  keyEpoch: number;
  phoneDeviceId: string;
  phoneIdentityPublicKey: string;
  phoneToMacKey: Uint8Array;
  macToPhoneKey: Uint8Array;
  lastInboundCounter: number;
  nextOutboundCounter: number;
  isResumed: boolean;
  firstOutboundSeq: number;
  lastRelayedCursor: number;
}

async function aesGcmSeal(
  keyBytes: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
): Promise<{ ciphertext: Uint8Array; tag: Uint8Array }> {
  return getSecureBackend().seal(keyBytes, nonce, plaintext);
}

async function aesGcmOpen(
  keyBytes: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  tag: Uint8Array,
): Promise<Uint8Array | null> {
  return getSecureBackend().open(keyBytes, nonce, ciphertext, tag);
}

export class MacSecureTransport {
  private readonly options: MacTransportOptions;
  private readonly now: () => number;
  private readonly trustedPhones: TrustedPhoneStore;
  private readonly replay: OutboundReplayBuffer;
  private pending: PendingHandshake | null = null;
  private session: ActiveSession | null = null;
  private nextKeyEpoch = 1;
  private pairingExpiresAt: number;
  private lastError: SecureError | null = null;

  constructor(options: MacTransportOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.trustedPhones = options.trustedPhones ?? new MemoryTrustedPhoneStore();
    this.replay = new OutboundReplayBuffer(options.replayEpoch ?? toHex(randomBytes(16)));
    this.pairingExpiresAt = options.pairingExpiresAt ?? this.now() + MAX_PAIRING_AGE_MS;
  }

  get replayEpoch(): string {
    return this.replay.replayEpoch;
  }

  get keyEpoch(): number {
    return this.nextKeyEpoch;
  }

  isReady(): boolean {
    // The channel is usable as soon as clientAuth completes; `isResumed` only
    // tracks whether the phone asked to replay buffered outbound messages.
    return Boolean(this.session);
  }

  lastSecureError(): SecureError | null {
    return this.lastError;
  }

  trustedPhoneKeys(): Record<string, string> {
    return this.trustedPhones.all();
  }

  /**
   * Revokes one pairing. A phone that is connected right now also loses its
   * keys, so its next frame fails to decrypt; the caller sends the returned
   * `secureError` so it goes back to "re-pair required" instead of hanging.
   */
  forgetTrustedPhone(phoneDeviceId: string): {
    forgotten: boolean;
    connected: boolean;
    reply: string | null;
  } {
    const deviceId = phoneDeviceId.trim();
    if (!deviceId || this.trustedPhones.get(deviceId) === undefined) {
      return { forgotten: false, connected: false, reply: null };
    }
    this.trustedPhones.forget(deviceId);
    const connected = this.session?.phoneDeviceId === deviceId;
    if (connected) this.session = null;
    return {
      forgotten: true,
      connected,
      reply: JSON.stringify(secureError("phone_not_trusted")),
    };
  }

  createPairingPayload(relayUrl?: string): PairingPayload {
    this.pairingExpiresAt = this.now() + MAX_PAIRING_AGE_MS;
    return {
      v: PAIRING_QR_VERSION,
      relay: relayUrl ?? this.options.relayUrl ?? "",
      sessionId: this.options.sessionId,
      macDeviceId: this.options.macDeviceId,
      macIdentityPublicKey: this.options.identity.publicKeyB64,
      expiresAt: this.pairingExpiresAt,
      displayName: this.options.displayName ?? "",
    };
  }

  async handleIncoming(raw: string): Promise<InboundResult> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { handled: false, replies: [], applicationMessages: [] };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { handled: false, replies: [], applicationMessages: [] };
    }
    const message = parsed as Record<string, unknown>;
    const kind = normalizeNonEmptyString(message.kind);
    if (!kind) {
      if (message.method || message.id != null) {
        return {
          handled: true,
          replies: [JSON.stringify(secureError("update_required"))],
          applicationMessages: [],
        };
      }
      return { handled: false, replies: [], applicationMessages: [] };
    }

    switch (kind) {
    case "clientHello":
      return this.handleClientHello(message);
    case "clientAuth":
      return this.handleClientAuth(message);
    case "resumeState":
      return this.handleResumeState(message);
    case "encryptedEnvelope":
      return this.handleEncryptedEnvelope(message);
    default:
      return { handled: false, replies: [], applicationMessages: [] };
    }
  }

  private fail(error: SecureError): InboundResult {
    this.lastError = error;
    return { handled: true, replies: [JSON.stringify(error)], applicationMessages: [] };
  }

  private async handleClientHello(message: Record<string, unknown>): Promise<InboundResult> {
    const protocolVersion = Number(message.protocolVersion);
    const incomingSessionId = normalizeNonEmptyString(message.sessionId);
    const handshakeMode = normalizeNonEmptyString(message.handshakeMode) as HandshakeMode;
    const phoneDeviceId = normalizeNonEmptyString(message.phoneDeviceId);
    const phoneIdentityPublicKey = normalizeNonEmptyString(message.phoneIdentityPublicKey);
    const phoneEphemeralPublicKey = normalizeNonEmptyString(message.phoneEphemeralPublicKey);
    const clientNonceBase64 = normalizeNonEmptyString(message.clientNonce);

    if (protocolVersion !== SECURE_PROTOCOL_VERSION || incomingSessionId !== this.options.sessionId) {
      return this.fail(secureError("update_required"));
    }
    if (!phoneDeviceId || !phoneIdentityPublicKey || !phoneEphemeralPublicKey || !clientNonceBase64) {
      return this.fail(secureError("invalid_client_hello"));
    }
    if (handshakeMode !== HANDSHAKE_MODE_QR_BOOTSTRAP && handshakeMode !== HANDSHAKE_MODE_TRUSTED_RECONNECT) {
      return this.fail(secureError("invalid_handshake_mode"));
    }
    if (handshakeMode === HANDSHAKE_MODE_QR_BOOTSTRAP && this.now() >= this.pairingExpiresAt) {
      return this.fail(secureError("pairing_expired"));
    }

    const trustedPhonePublicKey = this.trustedPhones.get(phoneDeviceId);
    if (handshakeMode === HANDSHAKE_MODE_TRUSTED_RECONNECT) {
      if (!trustedPhonePublicKey) return this.fail(secureError("phone_not_trusted"));
      if (trustedPhonePublicKey !== phoneIdentityPublicKey) {
        return this.fail(secureError("phone_identity_changed"));
      }
    }

    const clientNonce = decodeNonce(clientNonceBase64);
    if (!clientNonce) return this.fail(secureError("invalid_client_nonce"));
    if (fromBase64(phoneIdentityPublicKey).length !== 32) return this.fail(secureError("invalid_client_hello"));
    if (fromBase64(phoneEphemeralPublicKey).length !== 32) {
      return this.fail(secureError("invalid_phone_ephemeral_key"));
    }

    const ephemeral = await generateEphemeralKeyPair();
    const serverNonce = randomBytes(32);
    const keyEpoch = this.nextKeyEpoch;
    const expiresAtForTranscript = handshakeMode === HANDSHAKE_MODE_QR_BOOTSTRAP ? this.pairingExpiresAt : 0;
    const transcriptBytes = buildTranscriptBytes({
      sessionId: this.options.sessionId,
      protocolVersion: SECURE_PROTOCOL_VERSION,
      handshakeMode,
      keyEpoch,
      macDeviceId: this.options.macDeviceId,
      phoneDeviceId,
      macIdentityPublicKey: this.options.identity.publicKeyB64,
      phoneIdentityPublicKey,
      macEphemeralPublicKey: ephemeral.publicKeyB64,
      phoneEphemeralPublicKey,
      clientNonce: clientNonceBase64,
      serverNonce: encodeNonce(serverNonce),
      expiresAtForTranscript,
    });
    const macSignature = await signBytes(this.options.identity.privateKey, transcriptBytes);

    this.pending = {
      sessionId: this.options.sessionId,
      handshakeMode,
      keyEpoch,
      phoneDeviceId,
      phoneIdentityPublicKey,
      phoneEphemeralPublicKey,
      ephemeral,
      transcriptBytes,
      expiresAtForTranscript,
    };

    const serverHello: ServerHello = {
      kind: "serverHello",
      protocolVersion: SECURE_PROTOCOL_VERSION,
      sessionId: this.options.sessionId,
      handshakeMode,
      macDeviceId: this.options.macDeviceId,
      macIdentityPublicKey: this.options.identity.publicKeyB64,
      macEphemeralPublicKey: ephemeral.publicKeyB64,
      serverNonce: encodeNonce(serverNonce),
      keyEpoch,
      bridgeReplayEpoch: this.replay.replayEpoch,
      expiresAtForTranscript,
      macSignature: toBase64(macSignature),
      clientNonce: clientNonceBase64,
      displayName: this.options.displayName ?? "",
    };
    return { handled: true, replies: [JSON.stringify(serverHello)], applicationMessages: [] };
  }

  private async handleClientAuth(message: Record<string, unknown>): Promise<InboundResult> {
    const pending = this.pending;
    if (!pending) return this.fail(secureError("unexpected_client_auth"));

    const incomingSessionId = normalizeNonEmptyString(message.sessionId);
    const phoneDeviceId = normalizeNonEmptyString(message.phoneDeviceId);
    const keyEpoch = Number(message.keyEpoch);
    const phoneSignature = normalizeNonEmptyString(message.phoneSignature);
    if (
      incomingSessionId !== pending.sessionId
      || phoneDeviceId !== pending.phoneDeviceId
      || keyEpoch !== pending.keyEpoch
      || !phoneSignature
    ) {
      this.pending = null;
      return this.fail(secureError("invalid_client_auth"));
    }
    if (pending.handshakeMode === HANDSHAKE_MODE_QR_BOOTSTRAP && this.now() >= pending.expiresAtForTranscript) {
      this.pending = null;
      return this.fail(secureError("pairing_expired"));
    }

    const transcriptBytes = pending.transcriptBytes;
    const clientAuthTranscript = buildClientAuthTranscript(transcriptBytes);
    if (!(await verifySignature(pending.phoneIdentityPublicKey, phoneSignature, clientAuthTranscript))) {
      this.pending = null;
      return this.fail(secureError("invalid_phone_signature"));
    }

    let sharedSecret: Uint8Array;
    try {
      sharedSecret = await deriveSharedSecret(pending.ephemeral.privateKey, pending.phoneEphemeralPublicKey);
    } catch {
      this.pending = null;
      return this.fail(secureError("invalid_phone_ephemeral_key"));
    }

    const keys = await deriveSessionKeys({
      sharedSecret,
      transcriptBytes,
      sessionId: pending.sessionId,
      macDeviceId: this.options.macDeviceId,
      phoneDeviceId: pending.phoneDeviceId,
      keyEpoch: pending.keyEpoch,
    });

    this.session = {
      sessionId: pending.sessionId,
      keyEpoch: pending.keyEpoch,
      phoneDeviceId: pending.phoneDeviceId,
      phoneIdentityPublicKey: pending.phoneIdentityPublicKey,
      phoneToMacKey: keys.phoneToMacKey,
      macToPhoneKey: keys.macToPhoneKey,
      lastInboundCounter: -1,
      nextOutboundCounter: 0,
      isResumed: false,
      firstOutboundSeq: this.replay.nextSeq,
      lastRelayedCursor: 0,
    };
    this.nextKeyEpoch = pending.keyEpoch + 1;

    if (
      pending.handshakeMode === HANDSHAKE_MODE_QR_BOOTSTRAP
      || this.trustedPhones.get(pending.phoneDeviceId)
    ) {
      this.trustedPhones.remember(pending.phoneDeviceId, pending.phoneIdentityPublicKey);
      this.options.onTrustedPhoneUpdate?.(pending.phoneDeviceId, pending.phoneIdentityPublicKey);
    }
    if (pending.handshakeMode === HANDSHAKE_MODE_QR_BOOTSTRAP) {
      this.replay.reset();
      this.session.firstOutboundSeq = this.replay.nextSeq;
    }

    const completedMode = pending.handshakeMode;
    this.pending = null;
    this.options.onSessionReady?.({
      phoneDeviceId: this.session.phoneDeviceId,
      handshakeMode: completedMode,
      keyEpoch: this.session.keyEpoch,
    });

    return {
      handled: true,
      replies: [JSON.stringify({
        kind: "secureReady",
        sessionId: this.session.sessionId,
        keyEpoch: this.session.keyEpoch,
        macDeviceId: this.options.macDeviceId,
      })],
      applicationMessages: [],
    };
  }

  private async handleResumeState(message: Record<string, unknown>): Promise<InboundResult> {
    const session = this.session;
    if (!session) return { handled: true, replies: [], applicationMessages: [] };
    const incomingSessionId = normalizeNonEmptyString(message.sessionId);
    const keyEpoch = Number(message.keyEpoch);
    if (incomingSessionId !== this.options.sessionId || keyEpoch !== session.keyEpoch) {
      return { handled: true, replies: [], applicationMessages: [] };
    }

    const lastAppliedBridgeOutboundSeq = Number(message.lastAppliedBridgeOutboundSeq) || 0;
    const phoneReplayEpoch = normalizeNonEmptyString(message.bridgeReplayEpoch);
    session.isResumed = true;

    const plan = this.replay.planReplay(lastAppliedBridgeOutboundSeq, {
      firstOutboundSeq: session.firstOutboundSeq,
      phoneReplayEpoch,
    });
    session.lastRelayedCursor = plan.cursor;

    const replies: string[] = [];
    if (plan.reset) {
      replies.push(await this.encryptPayload(JSON.stringify({
        method: "remodex/bufferedReplay/reset",
        params: {
          remodexBufferedReplayReset: true,
          resetBridgeOutboundSeqTo: plan.reset.resetBridgeOutboundSeqTo,
          bridgeReplayEpoch: plan.reset.bridgeReplayEpoch,
        },
      })));
    }
    if (plan.gap) {
      replies.push(await this.encryptPayload(JSON.stringify({
        method: "remodex/bufferedReplay/gap",
        params: {
          remodexBufferedReplayGap: true,
          ...plan.gap,
        },
      })));
      replies.push(await this.encryptPayload(JSON.stringify({
        method: "remodex/bufferedReplay/completed",
        params: { remodexBufferedReplayComplete: true },
      })));
    }
    for (const frame of plan.frames) {
      replies.push(await this.encryptFrame(frame));
    }
    if (plan.completedMarker && plan.frames.some((frame) => frame.replayed) && !plan.gap) {
      replies.push(await this.encryptPayload(JSON.stringify({
        method: "remodex/bufferedReplay/completed",
        params: { remodexBufferedReplayComplete: true },
      })));
    }
    return { handled: true, replies, applicationMessages: [] };
  }

  private async handleEncryptedEnvelope(message: Record<string, unknown>): Promise<InboundResult> {
    const session = this.session;
    if (!session) return this.fail(secureError("secure_channel_unavailable"));

    const envelope = message as unknown as EncryptedEnvelope;
    const incomingSessionId = normalizeNonEmptyString(message.sessionId);
    const keyEpoch = Number(message.keyEpoch);
    const sender = normalizeNonEmptyString(message.sender);
    const counter = Number(message.counter);
    if (
      incomingSessionId !== this.options.sessionId
      || keyEpoch !== session.keyEpoch
      || sender !== SECURE_SENDER_IPHONE
      || !Number.isInteger(counter)
      || counter <= session.lastInboundCounter
    ) {
      return this.fail(secureError("invalid_envelope"));
    }

    const plaintext = await aesGcmOpen(
      session.phoneToMacKey,
      getSecureBackend().aesNonce("iphone", counter),
      fromBase64(envelope.ciphertext ?? ""),
      fromBase64(envelope.tag ?? ""),
    );
    if (!plaintext) return this.fail(secureError("decrypt_failed"));
    session.lastInboundCounter = counter;

    const payloadObject = safeParseObject(fromUtf8(plaintext)) as { payloadText?: unknown } | null;
    const payloadText = normalizeNonEmptyString(payloadObject?.payloadText);
    if (!payloadText) return this.fail(secureError("invalid_payload"));

    return {
      handled: true,
      replies: [],
      applicationMessages: [{ text: payloadText }],
    };
  }

  /** Buffers an application message and returns its live envelope, if the channel is resumed. */
  async queueOutbound(payloadText: string): Promise<string | null> {
    const normalized = normalizeNonEmptyString(payloadText);
    if (!normalized) return null;
    const entry = this.replay.enqueue(normalized);
    if (!this.session?.isResumed) return null;
    return this.encryptFrame({
      bridgeOutboundSeq: entry.bridgeOutboundSeq,
      payloadText: entry.payloadText,
      replayed: false,
    });
  }

  /** Encrypts an arbitrary payload without consuming a replay sequence (protocol markers). */
  async encryptPayload(payloadText: string): Promise<string> {
    const session = this.session;
    if (!session) throw new Error("secure channel is not ready");
    const counter = session.nextOutboundCounter;
    session.nextOutboundCounter += 1;
    const { ciphertext, tag } = await aesGcmSeal(
      session.macToPhoneKey,
      getSecureBackend().aesNonce("mac", counter),
      new TextEncoder().encode(JSON.stringify({ payloadText })),
    );
    return JSON.stringify({
      kind: "encryptedEnvelope",
      v: SECURE_PROTOCOL_VERSION,
      sessionId: session.sessionId,
      keyEpoch: session.keyEpoch,
      sender: SECURE_SENDER_MAC,
      counter,
      ciphertext: toBase64(ciphertext),
      tag: toBase64(tag),
    });
  }

  private async encryptFrame(frame: ReplayFrame): Promise<string> {
    const session = this.session;
    if (!session) throw new Error("secure channel is not ready");
    const counter = session.nextOutboundCounter;
    session.nextOutboundCounter += 1;
    const { ciphertext, tag } = await aesGcmSeal(
      session.macToPhoneKey,
      getSecureBackend().aesNonce("mac", counter),
      new TextEncoder().encode(JSON.stringify({
        bridgeOutboundSeq: frame.bridgeOutboundSeq,
        payloadText: frame.payloadText,
      })),
    );
    return JSON.stringify({
      kind: "encryptedEnvelope",
      v: SECURE_PROTOCOL_VERSION,
      sessionId: session.sessionId,
      keyEpoch: session.keyEpoch,
      sender: SECURE_SENDER_MAC,
      counter,
      ciphertext: toBase64(ciphertext),
      tag: toBase64(tag),
    });
  }

  /** Diagnostics used by tests and the bridge status screen. */
  debugState(): {
    ready: boolean;
    phase: string;
    keyEpoch: number;
    phoneDeviceId: string | null;
    lastInboundCounter: number;
    nextOutboundCounter: number;
    bufferedMessages: number;
    lastRelayedCursor: number;
  } {
    return {
      ready: this.isReady(),
      phase: this.session ? (this.session.isResumed ? "encrypted" : "handshaking") : "waiting",
      keyEpoch: this.session?.keyEpoch ?? 0,
      phoneDeviceId: this.session?.phoneDeviceId ?? null,
      lastInboundCounter: this.session?.lastInboundCounter ?? -1,
      nextOutboundCounter: this.session?.nextOutboundCounter ?? 0,
      bufferedMessages: this.replay.size,
      lastRelayedCursor: this.session?.lastRelayedCursor ?? 0,
    };
  }
}

export type { ClientAuth, ClientHello, ServerHello };
