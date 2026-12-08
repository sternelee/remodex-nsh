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
  /**
   * What the user calls this Mac on this phone. The original app kept the same
   * nickname on the iPhone only, and so does this one: the Mac never hears it.
   */
  nickname?: string;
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
  /** The Mac this phone was last driving; kept for older profiles and readers. */
  trustedMac?: TrustedMacRecord;
  /** Every Mac this phone trusts, so a phone can drive more than one machine. */
  trustedMacs?: TrustedMacRecord[];
  /** Which entry of `trustedMacs` the phone is connected to. */
  activeMacId?: string;
  pendingLogin?: StoredPendingLogin;
  pendingLoginCallback?: StoredLoginCallback;
  /** Tasks the user pinned in the sidebar, in pin order. */
  pinnedThreadIds?: string[];
  /** How the timeline renders: text size and message-row tint. */
  appearance?: { textScale: string; bubble: string };
  /** Whether finished turns may raise a system alert on this phone. */
  alertsEnabled?: boolean;
  /** Defaults the composer starts from on tasks with no stored settings. */
  composerDefaults?: StoredComposerDefaults;
}

export interface StoredComposerDefaults {
  model: string;
  effort: string;
  serviceTier: "default" | "fast";
  accessMode: string;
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
    trustedMacs?: unknown;
    activeMacId?: unknown;
    pendingLogin?: unknown;
    pendingLoginCallback?: unknown;
    pinnedThreadIds?: unknown;
    composerDefaults?: unknown;
    alertsEnabled?: unknown;
    appearance?: unknown;
  };
  if (typeof record.phoneDeviceId !== "string" || !record.phoneDeviceId.trim()) return null;
  if (!isStoredKeyPair(record.stored)) return null;
  const profile: PhoneProfile = { phoneDeviceId: record.phoneDeviceId.trim(), stored: record.stored };
  const trusted = record.trustedMac;
  if (trusted && typeof trusted === "object" && !Array.isArray(trusted)) {
    const mac = trusted as {
      macDeviceId?: unknown;
      relayUrl?: unknown;
      displayName?: unknown;
      nickname?: unknown;
    };
    if (typeof mac.macDeviceId === "string" && typeof mac.relayUrl === "string") {
      profile.trustedMac = {
        macDeviceId: mac.macDeviceId,
        relayUrl: mac.relayUrl,
        displayName: typeof mac.displayName === "string" ? mac.displayName : "Mac",
        ...(typeof mac.nickname === "string" && mac.nickname.trim()
          ? { nickname: mac.nickname.trim() }
          : {}),
      };
    }
  }
  const macs: TrustedMacRecord[] = [];
  const pushMac = (entry: unknown): void => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
    const mac = entry as {
      macDeviceId?: unknown;
      relayUrl?: unknown;
      displayName?: unknown;
      nickname?: unknown;
    };
    if (typeof mac.macDeviceId !== "string" || !mac.macDeviceId.trim()) return;
    if (typeof mac.relayUrl !== "string" || !mac.relayUrl.trim()) return;
    if (macs.some((existing) => existing.macDeviceId === mac.macDeviceId)) return;
    macs.push({
      macDeviceId: mac.macDeviceId,
      relayUrl: mac.relayUrl,
      displayName: typeof mac.displayName === "string" && mac.displayName.trim() ? mac.displayName : "Mac",
      ...(typeof mac.nickname === "string" && mac.nickname.trim()
        ? { nickname: mac.nickname.trim() }
        : {}),
    });
  };
  if (Array.isArray(record.trustedMacs)) {
    for (const entry of record.trustedMacs) pushMac(entry);
  }
  if (typeof record.activeMacId === "string" && record.activeMacId.trim()) {
    profile.activeMacId = record.activeMacId.trim();
  }
  if (macs.length > 0) profile.trustedMacs = macs;
  const pending = record.pendingLogin;
  if (profile.trustedMac) {
    const list = profile.trustedMacs ?? [];
    if (!list.some((entry) => entry.macDeviceId === profile.trustedMac?.macDeviceId)) {
      list.unshift(profile.trustedMac);
    }
    profile.trustedMacs = list;
    if (!profile.activeMacId) profile.activeMacId = profile.trustedMac.macDeviceId;
  }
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
  if (typeof record.alertsEnabled === "boolean") profile.alertsEnabled = record.alertsEnabled;
  if (record.appearance && typeof record.appearance === "object") {
    const appearance = record.appearance as { textScale?: unknown; bubble?: unknown };
    profile.appearance = {
      textScale: typeof appearance.textScale === "string" ? appearance.textScale : "default",
      bubble: typeof appearance.bubble === "string" ? appearance.bubble : "muted",
    };
  }
  const defaults = record.composerDefaults;
  if (defaults && typeof defaults === "object" && !Array.isArray(defaults)) {
    const row = defaults as { model?: unknown; effort?: unknown; serviceTier?: unknown; accessMode?: unknown };
    profile.composerDefaults = {
      model: typeof row.model === "string" ? row.model : "",
      effort: typeof row.effort === "string" ? row.effort : "",
      serviceTier: row.serviceTier === "fast" ? "fast" : "default",
      accessMode: typeof row.accessMode === "string" ? row.accessMode : "on-request",
    };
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
  const macs = trustedMacsOf(profile);
  const active = activeTrustedMac(profile);
  return JSON.stringify({
    version: 1,
    phoneDeviceId: profile.phoneDeviceId,
    stored: profile.stored,
    trustedMac: active ?? null,
    trustedMacs: macs,
    activeMacId: active?.macDeviceId ?? null,
    pendingLogin: profile.pendingLogin ?? null,
    pendingLoginCallback: profile.pendingLoginCallback ?? null,
    pinnedThreadIds: profile.pinnedThreadIds ?? [],
    composerDefaults: profile.composerDefaults ?? null,
    alertsEnabled: profile.alertsEnabled ?? true,
    appearance: profile.appearance ?? null,
  });
}

/** Every Mac the phone trusts, with the legacy single record folded in. */
export function trustedMacsOf(profile: PhoneProfile): TrustedMacRecord[] {
  const list = (profile.trustedMacs ?? []).filter(
    (entry) => entry.macDeviceId && entry.relayUrl,
  );
  if (profile.trustedMac && !list.some((entry) => entry.macDeviceId === profile.trustedMac?.macDeviceId)) {
    list.unshift(profile.trustedMac);
  }
  return list;
}

/** The Mac the phone is currently driving, if any. */
export function activeTrustedMac(profile: PhoneProfile): TrustedMacRecord | undefined {
  const list = trustedMacsOf(profile);
  const wanted = profile.activeMacId;
  if (wanted) {
    const match = list.find((entry) => entry.macDeviceId === wanted);
    if (match) return match;
  }
  return profile.trustedMac ?? list[0];
}

/**
 * The name to show for a Mac: the nickname when one is set, else what the Mac
 * calls itself. Falls back to "Mac" because a record can outlive a rename.
 */
export function trustedMacName(mac: TrustedMacRecord | undefined | null): string {
  if (!mac) return "Mac";
  const nickname = mac.nickname?.trim();
  if (nickname) return nickname;
  return mac.displayName?.trim() || "Mac";
}

/** Returns a new list with `macDeviceId` renamed; an empty name clears it. */
export function renameTrustedMac(
  macs: TrustedMacRecord[],
  macDeviceId: string,
  nickname: string | null,
): TrustedMacRecord[] {
  const trimmed = (nickname ?? "").trim();
  return macs.map((mac) =>
    mac.macDeviceId === macDeviceId
      ? trimmed
        ? { ...mac, nickname: trimmed }
        : { macDeviceId: mac.macDeviceId, relayUrl: mac.relayUrl, displayName: mac.displayName }
      : mac,
  );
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
