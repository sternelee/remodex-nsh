// Mac relay registration payloads.
//
// The relay never learns anything about the E2EE payload; what it does need is
// enough metadata to route a phone to this Mac, decide whether the phone is
// trusted, and show a friendly name. Registration travels either as handshake
// headers (most relays) or as a `relayMacRegistration` control message.

import { isJsonObject, asString, asNumber } from "../core/json";
import { normalizeShortPairingCode } from "./url";

export interface MacRelayRegistration {
  sessionId?: string;
  /** Shared secret that authorizes push-notification registration for a session. */
  notificationSecret?: string;
  macDeviceId?: string;
  macIdentityPublicKey?: string;
  displayName?: string;
  trustedPhoneDeviceId?: string;
  trustedPhonePublicKey?: string;
  pairingCode?: string;
  pairingVersion?: number;
  pairingExpiresAt?: number;
}

export interface NormalizedMacRelayRegistration extends MacRelayRegistration {
  macDeviceId: string;
  macIdentityPublicKey: string;
  displayName: string;
  trustedPhoneDeviceId: string;
  trustedPhonePublicKey: string;
  pairingCode: string;
  pairingVersion: number;
}

function nonEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function positiveInteger(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return 0;
}

/** Mirrors the relay's normalization so both sides compare like with like. */
export function normalizeMacRegistration(registration: MacRelayRegistration): NormalizedMacRelayRegistration {
  return {
    sessionId: nonEmpty(registration.sessionId),
    macDeviceId: nonEmpty(registration.macDeviceId),
    macIdentityPublicKey: nonEmpty(registration.macIdentityPublicKey),
    displayName: nonEmpty(registration.displayName),
    trustedPhoneDeviceId: nonEmpty(registration.trustedPhoneDeviceId),
    trustedPhonePublicKey: nonEmpty(registration.trustedPhonePublicKey),
    pairingCode: normalizeShortPairingCode(registration.pairingCode),
    pairingVersion: positiveInteger(registration.pairingVersion),
    pairingExpiresAt: positiveInteger(registration.pairingExpiresAt),
    notificationSecret: nonEmpty(registration.notificationSecret),
  };
}

/**
 * Handshake headers for a Mac connection. Empty fields are omitted so the relay
 * keeps whatever it already knows instead of clearing it.
 */
export function buildMacRelayHeaders(registration: MacRelayRegistration): Record<string, string> {
  const normalized = normalizeMacRegistration(registration);
  const headers: Record<string, string> = { "x-role": "mac" };
  const put = (name: string, value: string | number | undefined) => {
    if (value === undefined || value === null) return;
    if (typeof value === "number" ? value > 0 : Boolean(value)) headers[name] = String(value);
  };
  put("x-notification-secret", normalized.notificationSecret ?? "");
  put("x-mac-device-id", normalized.macDeviceId);
  put("x-mac-identity-public-key", normalized.macIdentityPublicKey);
  put("x-machine-name", normalized.displayName);
  put("x-trusted-phone-device-id", normalized.trustedPhoneDeviceId);
  put("x-trusted-phone-public-key", normalized.trustedPhonePublicKey);
  put("x-pairing-code", normalized.pairingCode);
  put("x-pairing-version", normalized.pairingVersion);
  put("x-pairing-expires-at", normalized.pairingExpiresAt);
  return headers;
}

/** Control message form, for relays that read registration from the socket. */
export function buildMacRegistrationMessage(registration: MacRelayRegistration): string {
  const normalized = normalizeMacRegistration(registration);
  return JSON.stringify({
    kind: "relayMacRegistration",
    registration: {
      sessionId: normalized.sessionId,
      macDeviceId: normalized.macDeviceId,
      macIdentityPublicKey: normalized.macIdentityPublicKey,
      displayName: normalized.displayName,
      trustedPhoneDeviceId: normalized.trustedPhoneDeviceId,
      trustedPhonePublicKey: normalized.trustedPhonePublicKey,
      pairingCode: normalized.pairingCode,
      pairingVersion: normalized.pairingVersion,
      pairingExpiresAt: normalized.pairingExpiresAt,
    },
  });
}

/** Returns the registration carried by a control message, or null. */
export function parseMacRegistrationMessage(text: string): MacRelayRegistration | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isJsonObject(parsed) || parsed.kind !== "relayMacRegistration") return null;
  const registration = isJsonObject(parsed.registration) ? parsed.registration : null;
  if (!registration) return null;
  return {
    sessionId: asString(registration.sessionId),
    macDeviceId: asString(registration.macDeviceId),
    macIdentityPublicKey: asString(registration.macIdentityPublicKey),
    displayName: asString(registration.displayName),
    trustedPhoneDeviceId: asString(registration.trustedPhoneDeviceId),
    trustedPhonePublicKey: asString(registration.trustedPhonePublicKey),
    pairingCode: asString(registration.pairingCode),
    pairingVersion: asNumber(registration.pairingVersion) ?? 0,
    pairingExpiresAt: asNumber(registration.pairingExpiresAt) ?? 0,
  };
}
