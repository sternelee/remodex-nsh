// The phone side of Remodex, in nsh.
//
// `remodex-main/CodexMobile` implements this in Swift with Combine. The wire
// contract is identical, so everything below reuses the same E2EE transport and
// the same JSON-RPC envelopes the Mac bridge speaks:
//
//   1. A pasted pairing payload names the relay and session, or a trusted
//      reconnect resolves the Mac through `POST /v1/trusted/session/resolve`.
//   2. `clientHello` → `serverHello`, verified against the Mac's identity key.
//   3. `clientAuth` → `secureReady`, then `resumeState`.
//   4. Application requests ride inside `encryptedEnvelope` frames.

import { fromBase64, fromUtf8, randomId, toBase64 } from "../core/encoding";
import type { JsonObject, JsonValue } from "../core/json";
import { createRpcPeer, type RpcEnvelope, type RpcPeer, type RpcRequestId, buildResultEnvelope, buildErrorEnvelope } from "../codex/rpc";
import type { RelayConnector, RelaySocketLike } from "../relay/client";
import { RELAY_CLOSE_CODE, buildRelaySocketUrl, classifyRelayClose, shouldReconnectAfterClose } from "../relay/url";
import { resolveTrustedSession, type HttpPost } from "../relay/trusted-session";
import {
  HANDSHAKE_MODE_QR_BOOTSTRAP,
  HANDSHAKE_MODE_TRUSTED_RECONNECT,
  type EncryptedEnvelope,
  type PairingPayload,
  type ServerHello,
} from "../secure/protocol";
import type { IdentityWithKey } from "../secure/keys";
import {
  buildResumeState,
  createPhoneChannel,
  finishPhoneHandshake,
  startPhoneHandshake,
  type CompletedPhoneHandshake,
  type PendingPhoneHandshake,
  type SecureChannel,
} from "../secure/phone";

export const PHONE_CLIENT_NAME = "codexmobile_ios";
export const PHONE_CLIENT_VERSION = "4.0.0";
export const PHONE_REQUEST_TIMEOUT_MS = 20_000;
export const PHONE_RECONNECT_BACKOFF_MS = [1_000, 3_000];
export const PHONE_MAX_RECONNECT_ATTEMPTS = 10;

export type PhoneConnectionState =
  | "idle"
  | "resolving"
  | "handshaking"
  | "encrypted"
  | "reconnecting"
  | "unpaired"
  | "failed";

export interface PhoneSessionOptions {
  /** Pasted pairing payload (the QR contents). */
  pairing?: PairingPayload;
  /** Trusted reconnect through the relay's HTTP resolve endpoint. */
  trusted?: {
    macDeviceId: string;
    relayUrl: string;
    post: HttpPost;
  };
  identity: IdentityWithKey;
  phoneDeviceId: string;
  connector: RelayConnector;
  relayUrl?: string;
  now?: () => number;
  reconnect?: boolean;
  schedule?: (callback: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

export interface PhoneServerRequest {
  id: string;
  method: string;
  params: JsonValue;
}

export interface PhoneSession {
  readonly rpc: RpcPeer;
  state(): PhoneConnectionState;
  channel(): SecureChannel | null;
  macIdentityPublicKey(): string | null;
  displayName(): string | null;
  relayUrl(): string | null;
  sessionId(): string | null;
  lastError(): string | null;
  initialize(): Promise<JsonValue>;
  listThreads(params?: JsonValue): Promise<JsonValue>;
  readThread(threadId: string): Promise<JsonValue>;
  /** `extra` rides on `turn/start` (model, effort, serviceTier, collaborationMode). */
  startTurn(threadId: string, text: string, extra?: JsonObject): Promise<JsonValue>;
  interruptTurn(threadId: string, turnId?: string): Promise<JsonValue>;
  accountStatus(): Promise<JsonValue>;
  onNotification(handler: (envelope: RpcEnvelope) => void): void;
  /** Server-initiated requests (approvals, structured user input) awaiting an answer. */
  pendingRequests(): PhoneServerRequest[];
  onServerRequest(handler: (request: PhoneServerRequest) => void): void;
  /** Sends the JSON-RPC result for a pending server request. */
  respondToRequest(id: string, result: JsonValue): Promise<void>;
  rejectRequest(id: string, message: string): Promise<void>;
  onStateChange(handler: (state: PhoneConnectionState) => void): void;
  start(): void;
  /**
   * Reconnects now, without waiting for the backoff timer, and reports whether
   * the phone is encrypted afterwards. A live session is left alone: callers use
   * this when the app returns to the front, where the socket may have died
   * while the process was suspended and no event arrived to say so.
   */
  resumeNow(): Promise<boolean>;
  /** Resolves once the handshake finished or failed; the production UI ignores it. */
  ready(): Promise<void>;
  stop(): void;
  /** Feeds one relay frame; exported for tests and the memory relay. */
  handleFrame(frame: string): Promise<void>;
}

const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function safeFrame(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function createPhoneSession(options: PhoneSessionOptions): PhoneSession {
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? ((callback, ms) => setTimeout(callback, ms));
  const cancel = options.cancel ?? ((handle) => clearTimeout(handle as number));

  let state: PhoneConnectionState = "idle";
  let channel: SecureChannel | null = null;
  let connection: RelaySocketLike | null = null;
  let generation = 0;
  let completed: CompletedPhoneHandshake | null = null;
  let macPublicKey: string | null = options.pairing?.macIdentityPublicKey ?? null;
  let macName: string | null = options.pairing?.displayName ?? null;
  let relayUrl: string | null = options.relayUrl ?? options.pairing?.relay ?? options.trusted?.relayUrl ?? null;
  let sessionId: string | null = options.pairing?.sessionId ?? null;
  let lastError: string | null = null;
  let stopped = false;
  let timer: unknown = null;
  let reconnectAttempt = 0;
  let opening: Promise<void> | null = null;

  const stateHandlers: ((state: PhoneConnectionState) => void)[] = [];
  const notificationHandlers: ((envelope: RpcEnvelope) => void)[] = [];
  const serverRequestHandlers: ((request: PhoneServerRequest) => void)[] = [];
  const pending = new Map<string, PhoneServerRequest>();

  const rpc = createRpcPeer({
    send: (message) => {
      void sendText(message);
    },
    now,
    defaultTimeoutMs: PHONE_REQUEST_TIMEOUT_MS,
    idPrefix: "phone-",
  });
  rpc.onNotification((envelope) => {
    for (const handler of notificationHandlers) handler(envelope);
  });
  // Approvals and structured user-input prompts arrive as server *requests* and must
  // be answered with a JSON-RPC result; without this hook they hang the turn.
  rpc.onServerRequest((envelope) => {
    const id = String(envelope.id ?? "");
    const method = typeof envelope.method === "string" ? envelope.method : "";
    if (!id || !method) return;
    const request: PhoneServerRequest = {
      id,
      method,
      params: (envelope.params ?? {}) as JsonValue,
    };
    pending.set(id, request);
    for (const handler of serverRequestHandlers) handler(request);
  });

  function setState(next: PhoneConnectionState): void {
    if (state === next) return;
    state = next;
    for (const handler of stateHandlers) handler(next);
  }

  async function sendText(text: string): Promise<void> {
    const socket = connection;
    const active = channel;
    if (!socket || !active) return;
    const envelope = await active.encryptText(text);
    if (connection !== socket) return;
    try {
      await socket.write(JSON.stringify(envelope));
    } catch {
      // A closed socket surfaces through `state()`; nothing to report here.
    }
  }

  /** Reads frames until `predicate` matches; anything else is dispatched normally. */
  function waitForFrame(
    socket: RelaySocketLike,
    predicate: (frame: Record<string, unknown>) => boolean,
  ): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => {
      void (async () => {
        while (!stopped && connection === socket) {
          const raw = await socket.read();
          if (raw === null) {
            resolve(null);
            return;
          }
          const frame = safeFrame(typeof raw === "string" ? raw : fromUtf8(raw));
          if (!frame) continue;
          if (predicate(frame)) {
            resolve(frame);
            return;
          }
          await handleFrame(JSON.stringify(frame));
        }
        resolve(null);
      })();
    });
  }

  async function resolveMac(): Promise<void> {
    const trusted = options.trusted;
    if (sessionId && macPublicKey) return;
    if (!trusted) throw new Error("Paste this Mac's pairing payload to pair the phone.");
    if (!trusted.relayUrl) throw new Error("The relay URL is missing from the settings.");
    setState("resolving");
    const resolved = await resolveTrustedSession({
      relayUrl: trusted.relayUrl,
      macDeviceId: trusted.macDeviceId,
      phoneDeviceId: options.phoneDeviceId,
      identity: options.identity,
      now: now(),
      post: trusted.post,
    });
    sessionId = resolved.sessionId;
    macPublicKey = resolved.macIdentityPublicKey;
    macName = resolved.displayName;
    relayUrl = trusted.relayUrl;
  }

  function pairingPayload(): PairingPayload {
    if (options.pairing) return options.pairing;
    if (!relayUrl || !sessionId || !macPublicKey) {
      throw new Error("The trusted resolve did not return a usable session.");
    }
    return {
      v: 2,
      relay: relayUrl,
      sessionId,
      macDeviceId: options.trusted?.macDeviceId ?? "",
      macIdentityPublicKey: macPublicKey,
      expiresAt: now(),
      displayName: macName ?? "Mac",
    };
  }

  async function handshake(socket: RelaySocketLike): Promise<void> {
    const pairing = pairingPayload();
    const mode = options.pairing ? HANDSHAKE_MODE_QR_BOOTSTRAP : HANDSHAKE_MODE_TRUSTED_RECONNECT;
    const pending: PendingPhoneHandshake = await startPhoneHandshake({
      pairing,
      identity: options.identity,
      phoneDeviceId: options.phoneDeviceId,
      handshakeMode: mode,
      now: now(),
    });
    setState("handshaking");
    await socket.write(JSON.stringify(pending.clientHello));

    const serverFrame = await waitForFrame(socket, (frame) => frame.kind === "serverHello");
    if (!serverFrame) throw new Error("The Mac did not answer the secure handshake.");
    const serverHello = serverFrame as unknown as ServerHello;
    const finished = await finishPhoneHandshake(pending, serverHello, options.identity, now());
    completed = finished;
    channel = createPhoneChannel(finished);
    macPublicKey = serverHello.macIdentityPublicKey;
    macName = serverHello.displayName ?? macName;
    sessionId = serverHello.sessionId;

    await socket.write(JSON.stringify(finished.clientAuth));
    const readyFrame = await waitForFrame(socket, (frame) => frame.kind === "secureReady");
    if (!readyFrame) throw new Error("The Mac did not confirm the secure session.");
    setState("encrypted");
    await socket.write(JSON.stringify(buildResumeState(finished, 0)));
  }

  async function open(): Promise<void> {
    if (stopped) return;
    await resolveMac();
    if (!relayUrl || !sessionId) throw new Error("No relay session is known for this Mac.");
    const socket = await options.connector(buildRelaySocketUrl(relayUrl, sessionId, "iphone"), {
      "x-role": "iphone",
    });
    connection = socket;
    generation += 1;
    const current = generation;
    if (socket.closeCode === RELAY_CLOSE_CODE.sessionUnavailable) {
      lastError = "The Mac is offline right now.";
      setState("unpaired");
      return;
    }
    await handshake(socket);
    if (stopped || current !== generation) return;
    lastError = null;
    reconnectAttempt = 0;
    void pump(socket, current);
  }

  async function pump(socket: RelaySocketLike, current: number): Promise<void> {
    while (!stopped && connection === socket && current === generation) {
      const raw = await socket.read();
      if (raw === null) break;
      await handleFrame(typeof raw === "string" ? raw : fromUtf8(raw));
    }
    if (stopped || current !== generation) return;
    const reason = classifyRelayClose(socket.closeCode);
    if (reason === "session_unavailable") {
      lastError = "The Mac is offline right now.";
      setState("unpaired");
      return;
    }
    if (reason === "phone_replaced") {
      lastError = "Another phone took over this pairing.";
      setState("failed");
      return;
    }
    if (options.reconnect === false || !shouldReconnectAfterClose(reason)) {
      lastError = socket.closeReason ?? "Relay connection closed.";
      setState("failed");
      return;
    }
    scheduleReconnect();
  }

  function scheduleReconnect(): void {
    if (stopped) return;
    if (reconnectAttempt >= PHONE_MAX_RECONNECT_ATTEMPTS) {
      lastError = "Could not reach the Mac.";
      setState("failed");
      return;
    }
    const delay = PHONE_RECONNECT_BACKOFF_MS[Math.min(reconnectAttempt, PHONE_RECONNECT_BACKOFF_MS.length - 1)];
    reconnectAttempt += 1;
    setState("reconnecting");
    timer = schedule(() => {
      timer = null;
      void reconnect();
    }, delay);
  }

  async function reconnect(): Promise<void> {
    if (stopped) return;
    channel = null;
    completed = null;
    try {
      await open();
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      scheduleReconnect();
    }
  }

  async function handleFrame(frame: string): Promise<void> {
    const parsed = safeFrame(frame);
    if (!parsed) return;
    if (parsed.kind === "secureError") {
      lastError = typeof parsed.message === "string" ? parsed.message : "Secure error";
      setState("failed");
      return;
    }
    if (parsed.kind !== "encryptedEnvelope" || !channel) return;
    const decrypted = await channel.decryptEnvelope(parsed as unknown as EncryptedEnvelope);
    rpc.handleIncoming(decrypted.payloadText);
  }

  function requireChannel(task: string): void {
    if (!channel) throw new Error(`${task} needs an encrypted session.`);
  }

  return {
    rpc,
    resumeNow: async () => {
      if (stopped) return false;
      if (state === "encrypted" && channel) return true;
      // A pending backoff timer would race this attempt, so it is cancelled.
      if (timer !== null) {
        cancel(timer);
        timer = null;
      }
      reconnectAttempt = 0;
      await reconnect();
      return state === "encrypted";
    },
    state: () => state,
    channel: () => channel,
    macIdentityPublicKey: () => macPublicKey,
    displayName: () => macName,
    relayUrl: () => relayUrl,
    sessionId: () => sessionId,
    lastError: () => lastError,
    initialize: async () => {
      requireChannel("initialize");
      const result = await rpc.request("initialize", {
        clientInfo: { name: PHONE_CLIENT_NAME, version: PHONE_CLIENT_VERSION, title: "Remodex" },
        capabilities: { experimentalApi: true },
      });
      // The app-server handshake finishes with a bare `initialized` notification,
      // exactly like the Swift client: the warm bridge swallows it.
      rpc.notify("initialized");
      return result;
    },
    listThreads: async (params) => {
      requireChannel("thread/list");
      return rpc.request("thread/list", params ?? {});
    },
    readThread: async (threadId) => {
      requireChannel("thread/read");
      return rpc.request("thread/read", { threadId });
    },
    startTurn: async (threadId, text, extra) => {
      requireChannel("turn/start");
      return rpc.request("turn/start", {
        ...(extra ?? {}),
        threadId,
        input: [{ type: "text", text }],
      });
    },
    interruptTurn: async (threadId, turnId) => {
      requireChannel("turn/interrupt");
      const params: Record<string, JsonValue> = { threadId };
      if (turnId) params.turnId = turnId;
      return rpc.request("turn/interrupt", params);
    },
    accountStatus: async () => {
      requireChannel("account/status/read");
      return rpc.request("account/status/read", {});
    },
    onNotification: (handler) => {
      notificationHandlers.push(handler);
    },
    onServerRequest: (handler) => {
      serverRequestHandlers.push(handler);
      for (const request of pending.values()) handler(request);
    },
    pendingRequests: () => [...pending.values()],
    respondToRequest: async (id, result) => {
      pending.delete(id);
      await sendText(JSON.stringify(buildResultEnvelope(id, result)));
    },
    rejectRequest: async (id, message) => {
      pending.delete(id);
      await sendText(JSON.stringify(buildErrorEnvelope(id, -32000, message)));
    },
    onStateChange: (handler) => {
      stateHandlers.push(handler);
    },
    start: () => {
      stopped = false;
      if (opening) return;
      opening = open()
        .catch((error) => {
          lastError = error instanceof Error ? error.message : String(error);
          setState("failed");
        })
        .then(() => {
          opening = null;
        });
    },
    ready: () => opening ?? Promise.resolve(),
    stop: () => {
      stopped = true;
      opening = null;
      if (timer !== null) cancel(timer);
      timer = null;
      generation += 1;
      rpc.rejectAll(new Error("Phone session stopped."));
      if (connection) void connection.close(1000, "client stop");
      connection = null;
      channel = null;
      setState("idle");
    },
    handleFrame,
  };
}

/** One-line description used by the UI status row. */
export function describePhoneSession(session: PhoneSession): string {
  const name = session.displayName() ?? "unknown Mac";
  const relay = session.relayUrl() ?? "no relay";
  return `${name} via ${relay}: ${session.state()}`;
}

/** The 32-byte client nonce in the wire format (base64). */
export function encodePhoneNonce(nonce: Uint8Array): string {
  return toBase64(nonce);
}

/** Decodes a nonce echoed by the Mac. */
export function decodePhoneNonce(text: string): Uint8Array {
  return fromBase64(text);
}

/** Identifier minting shared with tests. */
export function phoneRequestId(): RpcRequestId {
  return randomId(12, ID_ALPHABET);
}
