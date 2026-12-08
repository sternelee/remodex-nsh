// Bridge session orchestration: relay socket <-> E2EE transport <-> Codex app-server.
// This is the nsh equivalent of phodex-bridge/src/bridge.js wiring, with the
// socket, clock and Codex runtime injected so it is testable headless.

import { MacSecureTransport, MemoryTrustedPhoneStore } from "../secure/mac";
import type { TrustedPhoneStore } from "../secure/mac";
import { createRelayClient } from "../relay/client";
import type { RelayClient } from "../relay/client";
import type { RelayConnector, RelayStatus } from "../relay/client";
import { buildMacRegistrationMessage } from "../relay/registration";
import type { MacRelayRegistration } from "../relay/registration";
import { classifyRelayClose, shouldReconnectAfterClose } from "../relay/url";
import type { RelayCloseReason } from "../relay/url";
import type { PairingPayload } from "../secure/protocol";
import type { IdentityWithKey } from "../secure/keys";
import {
  createBridgeRouter,
  isRecord,
  parseBridgeMessage,
} from "./router";
import type { AccountStatusReader, BridgeInitializeController, BridgeRouter } from "./router";
import type { AnyRecord } from "./router";
import { createBridgeStatusPublisher } from "./status";
import type { BridgeStatus } from "./status";
import { fitRelayPayload } from "./relay-budget";
import { randomId } from "../core/encoding";
import type { JsonValue } from "../core/json";

/** Bridge release version reported to the phone and used for compatibility gates. */
export const BRIDGE_VERSION = "4.0.0";
import type { BridgeHandler } from "./router";
import type { PendingAuthLoginStore } from "./pending-login";
import { enrichThreadRows } from "./runtime-settings";
import { isThreadRowMethod } from "./thread-meta";
import type { ThreadProvenanceEnricher, WorktreeOriginEnricher } from "./thread-meta";
import type { ThreadRuntimeSettings } from "./runtime-settings";
import {
  ACTIVITY_UPDATED_METHOD,
  activitySnapshotParams,
  activityUpdatedParams,
  createActivityDelivery,
  createActivityFollowList,
  createThreadActivityProjector,
} from "./activity";
import type { ActivityFollowList, ThreadActivityProjector } from "./activity";

export interface BridgeCodexIo {
  /** Writes a raw JSON-RPC line to the app-server stdin. */
  send(text: string): void;
  /** Registers the stdout line handler. */
  onMessage(handler: (raw: string) => void): void;
  /** Registers transport failure/exit reporting. */
  onFailure?(handler: (message: string) => void): void;
}

/** Receives one thread's settings update from the phone. */
export type ThreadSettingsSink = (threadId: string, settings: AnyRecord) => Promise<unknown>;

export interface BridgeSessionOptions {
  sessionId: string;
  relayUrl: string;
  displayName: string;
  identity: IdentityWithKey;
  /** Pairing expiry in epoch milliseconds; defaults to now + 5 minutes. */
  pairingExpiresAt?: number;
  codex: BridgeCodexIo;
  connector: RelayConnector;
  secure?: MacSecureTransport;
  trustedPhones?: TrustedPhoneStore;
  /** Called when a phone is trusted, so the host can persist it (reconnects survive a restart). */
  onTrustedPhoneSaved?: (phoneDeviceId: string, publicKey: string) => void;
  /** Secret the relay checks before accepting APNs pushes for this session. */
  notificationSecret?: string;
  /** Observes every frame Codex produces, before it is relayed (push tracking). */
  onCodexOutbound?: (raw: string) => void;
  /** Remembers the ChatGPT sign-in in flight so the account status can report it. */
  pendingLogin?: PendingAuthLoginStore;
  /** Device id and identity key of the phone the relay may resolve this session for. */
  trustedPhoneDeviceId?: string;
  trustedPhonePublicKey?: string;
  account: AccountStatusReader;
  /** Fills fork provenance the app-server drops from thread rows. */
  provenanceEnricher?: ThreadProvenanceEnricher;
  /** Groups Codex-managed worktree threads under the checkout they came from. */
  worktreeOriginEnricher?: WorktreeOriginEnricher;
  /** Reads the stored next-turn settings the phone should see on thread rows. */
  readThreadSettings?: (threadId: string) => ThreadRuntimeSettings | null;
  /** Persists a phone-driven runtime-settings change for one thread. */
  commitThreadSettings?: ThreadSettingsSink;
  /** Sends the change to Codex first, then persists it. */
  forwardThreadSettingsUpdate?: ThreadSettingsSink;
  /** True while a thread is between "phone" and "desktop app". */
  isThreadHandoffInProgress?: (threadId: string) => boolean;
  now?: () => number;
  bridgeVersion?: string;
  startWarm?: boolean;
  extraHandlers?: BridgeHandler[];
  onStatus?: (status: BridgeStatus) => void;
  onSecureError?: (code: string, message: string) => void;
  onPhoneMessage?: (raw: string) => void;
  /** Reports the connected client kind (iphone / android / mac). */
  onClientDeviceKind?: (kind: string | null) => void;
  /** Reports the phone app version seen in `initialize`. */
  onPhoneAppVersion?: (version: string | null) => void;
  /** Reports the compatibility warning text when a phone app update is required. */
  onCompatibilityWarning?: (message: string) => void;
  initializeController?: BridgeInitializeController;
  /** Projected thread activity; the session owns the projector and its delivery. */
  activityProjector?: ThreadActivityProjector;
  /** Threads the phone follows; shared with the handler that answers subscribe. */
  activityFollowers?: ActivityFollowList;
}

export interface BridgeSession {
  readonly router: BridgeRouter;
  readonly secure: MacSecureTransport;
  pairingPayloadText(): string;
  /** The pairing payload as data, so the CLI can hand it to `remodex up` readers. */
  pairingPayload(): PairingPayload;
  start(): void;
  stop(): void;
  status(): BridgeStatus;
  /** Test hook: deliver a raw relay frame as if it came from the phone. */
  handleRelayFrame(raw: string): Promise<void>;
  sendToPhone(text: string): Promise<void>;
  isEncrypted(): boolean;
  /** Pushes a bridge-originated notification (e.g. runtime settings) to the phone. */
  notifyPhone(method: string, params?: JsonValue): void;
  /** Bounded activity snapshots for the threads the phone subscribed to. */
  activity(): ThreadActivityProjector;
  /** Asks the phone to resync its activity state (after a reconnect). */
  resyncActivity(): void;
  /** Waits for every queued phone write to be encrypted and relayed. */
  settle(): Promise<void>;
  /**
   * Revokes one phone's pairing. Connected phones are cut off immediately, so
   * "remove this device" is not a promise the bridge cannot keep.
   */
  forgetTrustedPhone(phoneDeviceId: string): Promise<{ forgotten: boolean; connected: boolean }>;
  /**
   * Issues a bridge-owned request to the Codex app-server, for local UI work
   * (thread lists, account status) that must not wait on a phone round-trip.
   */
  codexRequest(method: string, params?: unknown, options?: { timeoutMs?: number }): Promise<JsonValue>;
}

export function createBridgeSession(options: BridgeSessionOptions): BridgeSession {
  const now = options.now ?? (() => Date.now());
  const pairingExpiresAt = options.pairingExpiresAt ?? now() + 5 * 60 * 1000;
  const trustedPhones = options.trustedPhones ?? new MemoryTrustedPhoneStore();
  let trustedPhoneDeviceId: string | undefined = options.trustedPhoneDeviceId;
  let trustedPhonePublicKey: string | undefined = options.trustedPhonePublicKey;
  // Assigned right after the secure transport; declared first so the trust hook can use it.
  let relay: RelayClient | null = null;
  const secure = options.secure ?? new MacSecureTransport({
    sessionId: options.sessionId,
    macDeviceId: options.identity.deviceId,
    identity: options.identity,
    displayName: options.displayName,
    relayUrl: options.relayUrl,
    now,
    pairingExpiresAt,
    trustedPhones,
    onTrustedPhoneUpdate: (phoneDeviceId, publicKey) => {
      trustedPhoneDeviceId = phoneDeviceId;
      trustedPhonePublicKey = publicKey;
      relay?.send(
        buildMacRegistrationMessage({
          sessionId: options.sessionId,
          macDeviceId: options.identity.deviceId,
          macIdentityPublicKey: options.identity.publicKeyB64,
          displayName: options.displayName,
          trustedPhoneDeviceId: phoneDeviceId,
          trustedPhonePublicKey: publicKey,
          pairingVersion: 2,
          pairingExpiresAt,
        }),
      );
      options.onTrustedPhoneSaved?.(phoneDeviceId, publicKey);
    },
  });

  const statusPublisher = createBridgeStatusPublisher({
    now,
    onBridgeStatus: (snapshot) => options.onStatus?.(snapshot),
  });

  let connectionStatus: "idle" | "connected" | "disconnected" = "idle";
  let lastError: string | null = null;
  let relayStatus: RelayStatus = "idle";
  let lastRelayActivityAt = 0;
  let phoneDeviceId: string | null = null;

  // Which method each forwarded request id belongs to, so responses can be
  // enriched (`thread/list` rows carry the stored runtime settings).
  const forwardedMethods = new Map<string, string>();

  // Activity is projected for every observed thread but only pushed for the
  // ones the phone subscribed to, coalesced so a burst of deltas costs one frame.
  const activityProjector = options.activityProjector ?? createThreadActivityProjector();
  const activityFollowers = options.activityFollowers ?? createActivityFollowList();
  const activityEpoch = randomId(16);
  const activityDelivery = createActivityDelivery({
    send: (delta) => {
      void sendToPhone(
        JSON.stringify({
          jsonrpc: "2.0",
          method: ACTIVITY_UPDATED_METHOD,
          params: activityUpdatedParams({ ...delta, upserts: delta.upserts, removedThreadIds: delta.removedThreadIds }, activityEpoch),
        }),
      );
    },
  });
  // Following the first thread turns delivery on; the last unfollow turns it off.
  activityDelivery.setFollows(activityFollowers.ids());
  activityFollowers.onChange(() => activityDelivery.setFollows(activityFollowers.ids()));

  const router = createBridgeRouter({
    bridgeVersion: options.bridgeVersion ?? BRIDGE_VERSION,
    send: (text) => sendToPhone(text),
    track: (work) => {
      pendingWork.add(work);
      void work.then(() => pendingWork.delete(work), () => pendingWork.delete(work));
    },
    forwardToCodex: (raw) => {
      const forwarded = parseBridgeMessage(raw);
      const id = forwarded?.id;
      if (forwarded && id !== undefined && id !== null) {
        forwardedMethods.set(String(id), forwarded.method ?? "");
      }
      options.codex.send(raw);
    },
    account: options.account,
    now,
    extraHandlers: options.extraHandlers,
    startWarm: options.startWarm,
    initializeController: options.initializeController,
    onClientDeviceKind: options.onClientDeviceKind,
    onPhoneAppVersion: options.onPhoneAppVersion,
    onCompatibilityWarning: options.onCompatibilityWarning,
    commitThreadSettings: options.commitThreadSettings,
    forwardThreadSettingsUpdate: options.forwardThreadSettingsUpdate,
    // Handlers that fan out to Codex themselves (the Pi runtime) skip the router.
    codexRequest,
    // A thread being handed to the desktop app refuses phone mutations until
    // the app owns its rollout writer.
    handoffGuard: {
      isThreadHandoffInProgress: (threadId) => options.isThreadHandoffInProgress?.(threadId) === true,
    },
  });

  // The relay only hands out this session id to a phone whose device id and
  // identity key the bridge has advertised, so remember the trusted phone here.
  if (!trustedPhoneDeviceId || !trustedPhonePublicKey) {
    const known = Object.entries(trustedPhones.all());
    if (known.length === 1) {
      trustedPhoneDeviceId = known[0][0];
      trustedPhonePublicKey = known[0][1];
    }
  }

  const registration: MacRelayRegistration = {
    sessionId: options.sessionId,
    macDeviceId: options.identity.deviceId,
    macIdentityPublicKey: options.identity.publicKeyB64,
    displayName: options.displayName,
    notificationSecret: options.notificationSecret,
    trustedPhoneDeviceId,
    trustedPhonePublicKey,
    pairingVersion: 2,
    pairingExpiresAt,
  };

  relay = createRelayClient({
    relayUrl: options.relayUrl,
    sessionId: options.sessionId,
    role: "mac",
    registration,
    connector: options.connector,
    onOpen: () => {
      connectionStatus = "connected";
      lastRelayActivityAt = now();
      lastError = null;
      publish();
    },
    onMessage: (raw) => {
      lastRelayActivityAt = now();
      void handleRelayFrame(raw);
    },
    onClose: (reason, closeCode) => {
      relayStatus = "closed";
      connectionStatus = "disconnected";
      lastError = describeClose(reason, closeCode);
      publish();
    },
    onError: (error) => {
      lastError = error.message;
    },
  });

  function describeClose(reason: RelayCloseReason, closeCode: number | null): string {
    switch (reason) {
      case "mac_replaced":
        return "Another Remodex bridge took over this session.";
      case "phone_replaced":
        return "A newer iPhone connection replaced the previous phone.";
      case "session_unavailable":
        return "This pairing session is no longer available on the relay.";
      case "mac_absence_buffer_full":
        return "The relay dropped buffered messages while the Mac was asleep.";
      case "closed":
        return "Relay connection closed.";
      default:
        return closeCode === null ? "Relay connection failed." : `Relay closed (${closeCode}).`;
    }
  }

  function publish(): void {
    statusPublisher.publish({
      sessionId: options.sessionId,
      connectionStatus,
      relayStatus,
      encrypted: secure.isReady(),
      phoneDeviceId,
      relayUrl: options.relayUrl,
      lastError,
    });
  }

  async function handleRelayFrame(raw: string): Promise<void> {
    if (typeof raw !== "string" || !raw) return;
    let inbound;
    try {
      inbound = await secure.handleIncoming(raw);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      publish();
      return;
    }
    if (!inbound.handled) return;

    for (const reply of inbound.replies) {
      await relay?.send(reply);
    }
    if (inbound.applicationMessages.length > 0) {
      phoneDeviceId = secure.debugState().phoneDeviceId ?? phoneDeviceId;
    }
    for (const message of inbound.applicationMessages) {
      options.onPhoneMessage?.(message.text);
      router.handle(message.text);
    }
    publish();
  }

  const inFlight = new Set<Promise<void>>();
  const pendingWork = new Set<Promise<unknown>>();
  const pendingCodex = new Map<
    string,
    { method: string; resolve: (value: JsonValue) => void; reject: (error: Error) => void; timer: unknown }
  >();

  function codexRequest(
    method: string,
    params?: unknown,
    requestOptions: { timeoutMs?: number } = {},
  ): Promise<JsonValue> {
    const timeoutMs = requestOptions.timeoutMs ?? 20_000;
    const id = `bridge-managed-${randomId(24)}`;
    return new Promise<JsonValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pendingCodex.delete(id)) return;
        reject(new Error(`Codex request timed out: ${method}`));
      }, timeoutMs);
      pendingCodex.set(id, { method, resolve, reject, timer });
      options.codex.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  function settleCodexResponse(parsed: Record<string, unknown>): boolean {
    const id = parsed.id;
    if (id === undefined || parsed.method !== undefined) return false;
    const entry = pendingCodex.get(String(id));
    if (!entry) return false;
    pendingCodex.delete(String(id));
    clearTimeout(entry.timer as ReturnType<typeof setTimeout>);
    const error = isRecord(parsed.error) ? parsed.error : null;
    if (error) {
      const message = typeof error.message === "string" ? error.message : `${entry.method} failed.`;
      entry.reject(new Error(message));
      return true;
    }
    entry.resolve((parsed.result ?? null) as JsonValue);
    return true;
  }

  async function writeToPhone(text: string): Promise<void> {
    if (!secure.isReady()) {
      // Nothing can be decrypted yet; drop instead of queueing plaintext.
      return;
    }
    const wire = await secure.queueOutbound(text);
    if (!wire) return;
    await relay?.send(wire);
  }

  function trackWork<T>(work: Promise<T>): Promise<T> {
    pendingWork.add(work);
    void work.then(() => pendingWork.delete(work), () => pendingWork.delete(work));
    return work;
  }

  /** Sends to the phone and tracks the write so `settle()` can wait on it. */
  function sendToPhone(text: string): Promise<void> {
    const write = writeToPhone(text).catch((error: unknown) => {
      lastError = error instanceof Error ? error.message : String(error);
    });
    inFlight.add(write);
    void write.then(() => inFlight.delete(write));
    return write;
  }

  /** Waits until every queued phone write has been encrypted and relayed. */
  async function settle(): Promise<void> {
    for (let round = 0; round < 64; round += 1) {
      if (inFlight.size === 0 && pendingWork.size === 0) {
        await Promise.resolve();
        if (inFlight.size === 0 && pendingWork.size === 0) return;
        continue;
      }
      await Promise.allSettled([...Array.from(inFlight), ...Array.from(pendingWork)]);
    }
  }

  async function forgetTrustedPhone(
    phoneDeviceId: string,
  ): Promise<{ forgotten: boolean; connected: boolean }> {
    const outcome = secure.forgetTrustedPhone(phoneDeviceId);
    if (outcome.reply) {
      // Telling the phone why beats letting it sit on a dead channel.
      await relay?.send(outcome.reply);
    }
    if (outcome.forgotten) publish();
    return { forgotten: outcome.forgotten, connected: outcome.connected };
  }

  options.codex.onMessage((raw) => {
    // Tracked, not fire-and-forget: row enrichment awaits disk reads before the
    // reply is relayed, so `settle()` must know this work is still outstanding.
    void trackWork(handleCodexMessage(raw));
  });
  options.codex.onFailure?.((message) => {
    lastError = message;
    publish();
  });

  async function handleCodexMessage(raw: string): Promise<void> {
    try {
      options.onCodexOutbound?.(raw);
    } catch {
      // Observation hooks must never break the relay path.
    }
    const request = parseBridgeMessage(raw);
    if (!request) {
      // Response envelope: normalize (initialize bookkeeping) then relay.
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      settleCodexResponse(parsed);
      const normalized = router.normalizeOutbound(parsed);
      if (!normalized) return;
      const responseId = normalized.id;
      const method = responseId === undefined || responseId === null
        ? undefined
        : forwardedMethods.get(String(responseId));
      if (method) forwardedMethods.delete(String(responseId));
      // A start/cancel/logout reply is the only place Codex tells us whether a
      // sign-in is on, so the store reads it before the frame leaves the bridge.
      try {
        options.pendingLogin?.observe(normalized, method);
      } catch {
        // Bookkeeping must never cost the phone its reply.
      }
      const enriched = method && options.readThreadSettings
        ? enrichThreadRows(method, normalized, options.readThreadSettings)
        : normalized;
      if (method && isThreadRowMethod(method) && isRecord(enriched)) {
        // Provenance and worktree origin both need disk, so they run before the
        // frame is relayed; a failure leaves the row usable rather than dropping it.
        try {
          await options.provenanceEnricher?.enrich(method, enriched);
          await options.worktreeOriginEnricher?.enrich(method, enriched);
        } catch {
          // Enrichment is an improvement, never a reason to lose the response.
        }
      }
      await sendToPhone(fitRelayPayload(JSON.stringify(enriched)));
      return;
    }
    // Every Codex frame also feeds the bounded activity projection; only the
    // subscribed threads (and only real changes) turn into a push.
    try {
      activityDelivery.ingest(activityProjector.observe(request));
    } catch {
      // Projection is a convenience: never lose the frame because of it.
    }
    try {
      // `account/login/completed` and `account/updated` settle a pending sign-in.
      options.pendingLogin?.observe(request);
    } catch {
      // Same rule as above: the notification still reaches the phone.
    }
    await sendToPhone(fitRelayPayload(raw));
  }

  return {
    router,
    secure,
    pairingPayloadText: () => JSON.stringify(secure.createPairingPayload(options.relayUrl)),
    pairingPayload: () => secure.createPairingPayload(options.relayUrl),
    start() {
      // createRelayClient connects eagerly; start() only wires up status.
      publish();
      statusPublisher.startHeartbeat({
        shouldPublish: () => connectionStatus === "connected",
        getLastRelayActivityAt: () => lastRelayActivityAt,
      });
    },
    stop() {
      statusPublisher.stopHeartbeat();
      relay.close();
      connectionStatus = "disconnected";
      publish();
    },
    status: () => statusPublisher.latest() ?? {
      sessionId: options.sessionId,
      connectionStatus,
      encrypted: secure.isReady(),
      phoneDeviceId,
      relayUrl: options.relayUrl,
      lastError,
    },
    handleRelayFrame,
    settle,
    forgetTrustedPhone,
    codexRequest,
    sendToPhone,
    activity: () => activityProjector,
    activityDelivery,
    resyncActivity(): void {
      // The phone missed frames while it was away: replay everything followed.
      const followed = activityProjector
        .entries()
        .filter((entry) => activityFollowers.has(entry.threadId));
      if (followed.length === 0) return;
      void sendToPhone(
        JSON.stringify({
          jsonrpc: "2.0",
          method: ACTIVITY_UPDATED_METHOD,
          params: activitySnapshotParams(followed, activityEpoch, activityDelivery.revision()),
        }),
      );
    },
  notifyPhone(method, params) {
    const envelope: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) envelope.params = params;
    void sendToPhone(JSON.stringify(envelope));
  },
    isEncrypted: () => secure.isReady(),
    get relayStatus() {
      return relayStatus;
    },
  } as BridgeSession & { relayStatus: RelayStatus };
}

/** Surfaces the close code so callers can distinguish "session gone" from a blip. */
export function describeRelayCloseCode(closeCode: number | null): RelayCloseReason {
  return classifyRelayClose(closeCode);
}

export function relayShouldReconnect(closeCode: number | null): boolean {
  return shouldReconnectAfterClose(classifyRelayClose(closeCode));
}
