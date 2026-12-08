// Persistent phone identity and the remembered trusted Mac.
//
// The Swift client keeps both in the keychain + UserDefaults. nsh only exposes
// the app data directory, so the profile is a single JSON file written through
// an injected store (desktop uses `${dataDir}/phone-profile.json`).

import type { StoredKeyPair } from "../secure/keys";

export interface TrustedMacRecord {
  macDeviceId: string;
  relayUrl: string;
  displayName: string;
}

/**
 * The ChatGPT sign-in this phone started, kept so relaunching mid-flow does not
 * lose it. It is scoped to one Mac, like the Swift client's per-device keys.
 */
export interface StoredPendingLogin {
  macDeviceId: string;
  loginId: string;
  authUrl: string;
  startedAt: number;
  expiresAt: number | null;
}

/** The browser call-back a phone captured and has not handed to Codex yet. */
export interface StoredLoginCallback {
  macDeviceId: string;
  loginId: string;
  callbackUrl: string;
  createdAt: number;
}

export interface PhoneProfile {
  phoneDeviceId: string;
  stored: StoredKeyPair;
  trustedMac?: TrustedMacRecord;
  pendingLogin?: StoredPendingLogin;
  pendingLoginCallback?: StoredLoginCallback;
  /** Tasks the user pinned in the sidebar, in pin order. */
  pinnedThreadIds?: string[];
}

export interface PhoneProfileStore {
  load(): Promise<PhoneProfile | null>;
  save(profile: PhoneProfile): Promise<void>;
}

function isStoredKeyPair(value: unknown): value is StoredKeyPair {
  if (!value || typeof value !== "object") return false;
  const record = value as { kind?: unknown; x?: unknown; d?: unknown };
  return record.kind === "identity" && typeof record.x === "string" && typeof record.d === "string";
}

/** Parses a persisted profile, returning null for anything unusable. */
export function parsePhoneProfile(value: unknown): PhoneProfile | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as {
    phoneDeviceId?: unknown;
    stored?: unknown;
    trustedMac?: unknown;
    pendingLogin?: unknown;
    pendingLoginCallback?: unknown;
    pinnedThreadIds?: unknown;
  };
  if (typeof record.phoneDeviceId !== "string" || !record.phoneDeviceId.trim()) return null;
  if (!isStoredKeyPair(record.stored)) return null;
  const profile: PhoneProfile = { phoneDeviceId: record.phoneDeviceId.trim(), stored: record.stored };
  const trusted = record.trustedMac;
  if (trusted && typeof trusted === "object" && !Array.isArray(trusted)) {
    const mac = trusted as { macDeviceId?: unknown; relayUrl?: unknown; displayName?: unknown };
    if (typeof mac.macDeviceId === "string" && typeof mac.relayUrl === "string") {
      profile.trustedMac = {
        macDeviceId: mac.macDeviceId,
        relayUrl: mac.relayUrl,
        displayName: typeof mac.displayName === "string" ? mac.displayName : "Mac",
      };
    }
  }
  const pending = record.pendingLogin;
  if (pending && typeof pending === "object" && !Array.isArray(pending)) {
    const login = pending as {
      macDeviceId?: unknown;
      loginId?: unknown;
      authUrl?: unknown;
      startedAt?: unknown;
      expiresAt?: unknown;
    };
    if (
      typeof login.macDeviceId === "string" &&
      typeof login.loginId === "string" &&
      typeof login.authUrl === "string" &&
      typeof login.startedAt === "number" &&
      Number.isFinite(login.startedAt)
    ) {
      profile.pendingLogin = {
        macDeviceId: login.macDeviceId,
        loginId: login.loginId,
        authUrl: login.authUrl,
        startedAt: login.startedAt,
        expiresAt:
          typeof login.expiresAt === "number" && Number.isFinite(login.expiresAt)
            ? login.expiresAt
            : null,
      };
    }
  }
  const callback = record.pendingLoginCallback;
  if (callback && typeof callback === "object" && !Array.isArray(callback)) {
    const saved = callback as {
      macDeviceId?: unknown;
      loginId?: unknown;
      callbackUrl?: unknown;
      createdAt?: unknown;
    };
    if (
      typeof saved.macDeviceId === "string" &&
      typeof saved.loginId === "string" &&
      typeof saved.callbackUrl === "string" &&
      typeof saved.createdAt === "number" &&
      Number.isFinite(saved.createdAt)
    ) {
      profile.pendingLoginCallback = {
        macDeviceId: saved.macDeviceId,
        loginId: saved.loginId,
        callbackUrl: saved.callbackUrl,
        createdAt: saved.createdAt,
      };
    }
  }
  const pinned = record.pinnedThreadIds;
  if (Array.isArray(pinned)) {
    const ids = pinned.filter(
      (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
    );
    if (ids.length) profile.pinnedThreadIds = ids;
  }
  return profile;
}

export function serializePhoneProfile(profile: PhoneProfile): string {
  return JSON.stringify({
    version: 1,
    phoneDeviceId: profile.phoneDeviceId,
    stored: profile.stored,
    trustedMac: profile.trustedMac ?? null,
    pendingLogin: profile.pendingLogin ?? null,
    pendingLoginCallback: profile.pendingLoginCallback ?? null,
    pinnedThreadIds: profile.pinnedThreadIds ?? [],
  });
}

/** Text-backed store, used by the desktop wiring and by tests. */
export function createTextProfileStore(
  read: () => Promise<string | null>,
  write: (text: string) => Promise<void>,
): PhoneProfileStore {
  return {
    load: async () => {
      const text = await read().catch(() => null);
      if (!text) return null;
      try {
        return parsePhoneProfile(JSON.parse(text));
      } catch {
        return null;
      }
    },
    save: async (profile) => {
      await write(serializePhoneProfile(profile));
    },
  };
}

/** In-memory store for tests and previews. */
export function createMemoryProfileStore(
  initial: PhoneProfile | null = null,
): PhoneProfileStore & { current(): PhoneProfile | null } {
  let profile = initial;
  return {
    load: async () => profile,
    save: async (next) => {
      profile = next;
    },
    current: () => profile,
  };
}
