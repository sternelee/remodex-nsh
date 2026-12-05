// Phone-role controller for the nsh UI.
//
// Owns one `PhoneSession` plus the persisted profile, and exposes the small,
// UI-shaped surface App.tsx needs. Everything is injectable so the same
// controller is exercised headlessly in tests.

import type { JsonValue } from "../core/json";
import { createPhoneSession, type PhoneConnectionState, type PhoneSession } from "../client/phone-session";
import { createMemoryProfileStore, type PhoneProfile, type PhoneProfileStore } from "../client/profile";
import type { RelayConnector } from "../relay/client";
import type { HttpPost } from "../relay/trusted-session";
import { generateDeviceIdentity, importIdentity, type IdentityWithKey } from "../secure/keys";
import { parsePairingPayload, type PairingPayload } from "../secure/protocol";
import {
  accountRows,
  normalizeThreadList,
  threadMessageLines,
  type ThreadMessageLine,
  type ThreadSummary,
} from "./state";

export interface PhoneUiSnapshot {
  state: PhoneConnectionState;
  displayName: string | null;
  relayUrl: string | null;
  sessionId: string | null;
  lastError: string | null;
  pairingPaste: string | null;
}

export interface PhoneConnectResult {
  ok: boolean;
  message: string;
}

export interface PhoneUiController {
  snapshot(): PhoneUiSnapshot;
  refresh(): void;
  /** Pairs with a pasted payload, or reconnects to the remembered Mac. */
  connect(pairingText?: string): Promise<PhoneConnectResult>;
  disconnect(): void;
  listThreads(): Promise<ThreadSummary[]>;
  openThread(threadId: string): Promise<ThreadMessageLine[]>;
  sendPrompt(threadId: string, text: string): Promise<string | null>;
  interruptTurn(threadId: string, turnId?: string): Promise<void>;
  accountLines(): Promise<Array<{ label: string; value: string }>>;
  onStateChange(handler: (snapshot: PhoneUiSnapshot) => void): void;
  profileRecord(): PhoneProfile;
  stop(): void;
}

export interface PhoneUiControllerOptions {
  profile?: PhoneProfile;
  store?: PhoneProfileStore;
  connector: RelayConnector;
  post: HttpPost;
  now?: () => number;
  reconnect?: boolean;
}

function emptySnapshot(): PhoneUiSnapshot {
  return {
    state: "idle",
    displayName: null,
    relayUrl: null,
    sessionId: null,
    lastError: null,
    pairingPaste: null,
  };
}

/** Builds a fresh profile (new phone device identity) when none is stored. */
export async function createPhoneProfile(store: PhoneProfileStore): Promise<PhoneProfile> {
  const existing = await store.load();
  if (existing) return existing;
  const generated = await generateDeviceIdentity();
  const profile: PhoneProfile = {
    phoneDeviceId: generated.identity.deviceId,
    stored: generated.stored,
  };
  await store.save(profile);
  return profile;
}

export function createPhoneController(config: PhoneUiControllerOptions): PhoneUiController {
  const now = config.now ?? (() => Date.now());
  const store = config.store ?? createMemoryProfileStore(config.profile ?? null);
  let profile: PhoneProfile = config.profile ?? {
    phoneDeviceId: "",
    stored: { kind: "identity", x: "", d: "" },
  };
  let identity: IdentityWithKey | null = null;
  let session: PhoneSession | null = null;
  let snapshot: PhoneUiSnapshot = emptySnapshot();
  const handlers: ((snapshot: PhoneUiSnapshot) => void)[] = [];

  function publish(): void {
    snapshot = session
      ? {
          state: session.state(),
          displayName: session.displayName(),
          relayUrl: session.relayUrl(),
          sessionId: session.sessionId(),
          lastError: session.lastError(),
          pairingPaste: null,
        }
      : { ...emptySnapshot(), displayName: profile.trustedMac?.displayName ?? null, lastError: snapshot.lastError };
    for (const handler of handlers) handler(snapshot);
  }

  async function ensureIdentity(): Promise<IdentityWithKey> {
    if (identity) return identity;
    if (!profile.phoneDeviceId || !profile.stored.x) {
      profile = await createPhoneProfile(store);
    }
    identity = await importIdentity(profile.stored, profile.phoneDeviceId);
    return identity;
  }

  async function rememberMac(pairing: PairingPayload): Promise<void> {
    profile = {
      ...profile,
      trustedMac: {
        macDeviceId: pairing.macDeviceId,
        relayUrl: pairing.relay,
        displayName: pairing.displayName ?? "Mac",
      },
    };
    await store.save(profile).catch(() => undefined);
  }

  async function connect(pairingText?: string): Promise<PhoneConnectResult> {
    let pairing: PairingPayload | null = null;
    if (typeof pairingText === "string" && pairingText.trim()) {
      pairing = parsePairingPayload(pairingText.trim());
      if (!pairing) {
        snapshot = { ...snapshot, lastError: "That pairing payload could not be read." };
        publish();
        return { ok: false, message: "That pairing payload could not be read." };
      }
    } else if (!profile.trustedMac) {
      snapshot = { ...snapshot, lastError: "Paste the pairing payload from the Mac first." };
      publish();
      return { ok: false, message: "Paste the pairing payload from the Mac first." };
    }

    const trusted = profile.trustedMac;
    const identityForSession = await ensureIdentity();
    if (session) {
      session.stop();
      session = null;
    }
    session = createPhoneSession({
      pairing: pairing ?? undefined,
      trusted: pairing || !trusted
        ? undefined
        : { macDeviceId: trusted.macDeviceId, relayUrl: trusted.relayUrl, post: config.post },
      identity: identityForSession,
      phoneDeviceId: profile.phoneDeviceId,
      connector: config.connector,
      reconnect: config.reconnect ?? true,
      now,
    });
    session.onStateChange(() => {
      publish();
    });
    session.start();
    await session.ready();
    publish();
    const ok = session.state() === "encrypted";
    if (ok && pairing) await rememberMac(pairing);
    return {
      ok,
      message: ok
        ? `Connected to ${session.displayName() ?? "the Mac"}.`
        : session.lastError() ?? "The Mac did not accept the secure session.",
    };
  }

  function requireSession(task: string): PhoneSession {
    if (!session) throw new Error(`${task} needs a connected Mac.`);
    return session;
  }

  return {
    snapshot: () => snapshot,
    refresh: () => {
      publish();
    },
    connect,
    disconnect: () => {
      if (session) session.stop();
      session = null;
      publish();
    },
    listThreads: async () => {
      const current = requireSession("Loading tasks");
      const value = (await current.listThreads({ limit: 50 })) as JsonValue;
      return normalizeThreadList(value, now());
    },
    openThread: async (threadId) => {
      const current = requireSession("Opening the task");
      const value = (await current.readThread(threadId)) as JsonValue;
      return threadMessageLines(value, 40);
    },
    sendPrompt: async (threadId, text) => {
      const current = requireSession("Sending");
      const value = (await current.startTurn(threadId, text)) as JsonValue;
      return readTurnId(value);
    },
    interruptTurn: async (threadId, turnId) => {
      const current = requireSession("Stopping the turn");
      await current.interruptTurn(threadId, turnId);
    },
    accountLines: async () => {
      const current = requireSession("Reading the account");
      return accountRows((await current.accountStatus()) as JsonValue);
    },
    onStateChange: (handler) => {
      handlers.push(handler);
    },
    profileRecord: () => profile,
    stop: () => {
      if (session) session.stop();
      session = null;
    },
  };
}

/** Reads the turn id out of a `turn/start` result. */
export function readTurnId(value: JsonValue | undefined): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, JsonValue>;
  const direct = record.turnId;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const turn = record.turn;
  if (turn && typeof turn === "object" && !Array.isArray(turn)) {
    const id = (turn as Record<string, JsonValue>).id;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  return null;
}
