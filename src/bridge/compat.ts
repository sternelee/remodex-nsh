// iPhone app compatibility gating.
// Mirrors phodex-bridge/src/ios-app-compatibility.js so an outdated App Store
// build is told to update instead of failing deep inside the handshake.

export const MINIMUM_SUPPORTED_IOS_APP_VERSION = "2.0";
// Bridges at or above this version refuse pre-2.0 iPhone builds outright.
export const IOS_APP_COMPATIBILITY_GATE_BRIDGE_VERSION = "2.0.0";
export const LEGACY_BRIDGE_VERSION_FOR_IOS_1_X = "1.5.1";
export const LEGACY_BRIDGE_DOWNGRADE_COMMAND = `npm install -g remodex@${LEGACY_BRIDGE_VERSION_FOR_IOS_1_X}`;

const UPDATE_REQUIRED_ERROR_CODE = "update_required";

/** Strips a leading `v`, keeps the numeric prefix, and rejects empty results. */
export function normalizeVersionString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/^v/i, "");
  const match = trimmed.match(/^[0-9]+(?:\.[0-9]+)*/);
  if (!match) return null;
  return match[0];
}

/** Compares dotted numeric versions segment by segment; missing segments count as 0. */
export function compareNumericVersions(left: string, right: string): number {
  const leftParts = (normalizeVersionString(left) ?? "0").split(".").map(toNumber);
  const rightParts = (normalizeVersionString(right) ?? "0").split(".").map(toNumber);
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const a = leftParts[index] ?? 0;
    const b = rightParts[index] ?? 0;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

function toNumber(value: string): number {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * True when the connected app is too old. Unknown or unparseable versions are
 * allowed through: the encrypted handshake still protects the session, and
 * wrongly gating a modern build would strand users with no escape hatch.
 */
export function shouldEnforceIOSAppCompatibility(
  minimumVersion: string | null,
  appVersion: string | null,
): boolean {
  const normalizedApp = normalizeVersionString(appVersion);
  const normalizedMinimum = normalizeVersionString(minimumVersion);
  if (!normalizedApp || !normalizedMinimum) return false;
  return compareNumericVersions(normalizedApp, normalizedMinimum) < 0;
}

export interface LegacyCompatibilityMessage {
  minimumSupportedIOSAppVersion: string;
  message: string;
}

export function buildLegacyIOSAppCompatibilityMessage(
  appVersion: string | null,
  options: { minimumVersion?: string } = {},
): LegacyCompatibilityMessage {
  const minimumVersion = normalizeVersionString(options.minimumVersion) ?? MINIMUM_SUPPORTED_IOS_APP_VERSION;
  const versionLabel = normalizeVersionString(appVersion) ?? "this version";
  return {
    minimumSupportedIOSAppVersion: minimumVersion,
    message:
      `This Mac bridge requires the Remodex iPhone app ${minimumVersion} or later. `
      + `The connected app is ${versionLabel}. Please update Remodex from the App Store.`,
  };
}

export interface IOSAppCompatibilitySnapshot {
  bridgeVersion: string | null;
  iosAppVersion: string | null;
  enforcesMinimumIOSAppVersion: boolean;
  isKnownIOSAppVersion: boolean;
  isCompatible: boolean;
  requiresAppUpdate: boolean;
  minimumSupportedIOSAppVersion: string;
  legacyBridgeVersion: string;
  downgradeCommand: string;
  message: string;
}

/** Decides whether a bridge build gates older iPhone builds at all. */
export function bridgeEnforcesIOSAppCompatibility(bridgeVersion: unknown): boolean {
  const normalized = normalizeVersionString(bridgeVersion);
  if (!normalized) return false;
  return compareNumericVersions(normalized, IOS_APP_COMPATIBILITY_GATE_BRIDGE_VERSION) >= 0;
}

export function buildIOSAppCompatibilitySnapshot(input: {
  bridgeVersion?: string | null;
  iosAppVersion?: string | null;
} = {}): IOSAppCompatibilitySnapshot {
  const bridgeVersion = normalizeVersionString(input.bridgeVersion);
  const iosAppVersion = normalizeVersionString(input.iosAppVersion);
  const enforces = bridgeEnforcesIOSAppCompatibility(bridgeVersion);

  const base: IOSAppCompatibilitySnapshot = {
    bridgeVersion,
    iosAppVersion,
    enforcesMinimumIOSAppVersion: enforces,
    isKnownIOSAppVersion: Boolean(iosAppVersion),
    isCompatible: true,
    requiresAppUpdate: false,
    minimumSupportedIOSAppVersion: MINIMUM_SUPPORTED_IOS_APP_VERSION,
    legacyBridgeVersion: LEGACY_BRIDGE_VERSION_FOR_IOS_1_X,
    downgradeCommand: LEGACY_BRIDGE_DOWNGRADE_COMMAND,
    message: "",
  };
  if (!enforces || !iosAppVersion) return base;

  const isCompatible = compareNumericVersions(iosAppVersion, MINIMUM_SUPPORTED_IOS_APP_VERSION) >= 0;
  return {
    ...base,
    isCompatible,
    requiresAppUpdate: !isCompatible,
    message: isCompatible ? "" : buildVersionSkewMessage(bridgeVersion, iosAppVersion),
  };
}

/** Full sentence shown to the user when the iPhone build is too old. */
export function buildVersionSkewMessage(bridgeVersion: string | null, iosAppVersion: string | null): string {
  const bridgeLabel = normalizeVersionString(bridgeVersion) || "this bridge";
  const appLabel = normalizeVersionString(iosAppVersion) || "an older version";
  return `Remodex bridge ${bridgeLabel} requires Remodex iPhone `
    + `${MINIMUM_SUPPORTED_IOS_APP_VERSION} or later. `
    + `Update the iPhone app from the App Store first, or install Remodex bridge `
    + `${LEGACY_BRIDGE_VERSION_FOR_IOS_1_X} to keep using iPhone ${appLabel}.`;
}

/** Maps a clientInfo.name onto the device kind shown in bridge status. */
export function classifyClientDeviceKind(clientName: unknown): string | null {
  const normalized = typeof clientName === "string" ? clientName.trim().toLowerCase() : "";
  if (!normalized) return null;
  if (normalized.includes("android")) return "android";
  if (normalized.includes("ios") || normalized.includes("iphone")) return "iphone";
  if (normalized.includes("mac") || normalized.includes("desktop")) return "mac";
  return null;
}

export interface UpdateRequiredErrorPayload {
  code: number;
  message: string;
  data: {
    errorCode: string;
    minimumSupportedAppVersion: string;
    bridgeVersion: string | null;
    clientVersion: string | null;
    compatibleBridgeVersion: string;
    downgradeCommand: string;
  };
}

/** The JSON-RPC error the bridge sends instead of initializing an outdated app. */
export function buildUpdateRequiredError(
  appVersion: string | null,
  bridgeVersion: string | null = null,
): UpdateRequiredErrorPayload {
  const snapshot = buildIOSAppCompatibilitySnapshot({ bridgeVersion, iosAppVersion: appVersion });
  return {
    // -32001 is the app-server's "client too old" code; keep it so the iPhone
    // shows its update screen instead of a generic transport failure.
    code: -32001,
    message: snapshot.message || buildLegacyIOSAppCompatibilityMessage(appVersion).message,
    data: {
      errorCode: "ios_app_update_required",
      minimumSupportedAppVersion: snapshot.minimumSupportedIOSAppVersion,
      bridgeVersion: snapshot.bridgeVersion,
      clientVersion: snapshot.iosAppVersion,
      compatibleBridgeVersion: snapshot.legacyBridgeVersion,
      downgradeCommand: snapshot.downgradeCommand,
    },
  };
}

