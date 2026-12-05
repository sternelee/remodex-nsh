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

export interface PhoneProfile {
  phoneDeviceId: string;
  stored: StoredKeyPair;
  trustedMac?: TrustedMacRecord;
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
  const record = value as { phoneDeviceId?: unknown; stored?: unknown; trustedMac?: unknown };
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
  return profile;
}

export function serializePhoneProfile(profile: PhoneProfile): string {
  return JSON.stringify({
    version: 1,
    phoneDeviceId: profile.phoneDeviceId,
    stored: profile.stored,
    trustedMac: profile.trustedMac ?? null,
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
