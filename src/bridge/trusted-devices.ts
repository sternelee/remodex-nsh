// The Mac's list of paired phones. Kept pure so the device sheet can be tested
// without a secure transport, and so the same rows serve the bridge screen and
// any future settings sheet.
export interface TrustedDeviceRow {
  deviceId: string;
  /** Short, human-checkable form of the phone's identity key. */
  fingerprint: string;
  /** True while this device is the one holding the encrypted channel. */
  connected: boolean;
}

export interface TrustedDeviceRowOptions {
  /** `secure.debugState().phoneDeviceId` once a handshake has completed. */
  connectedDeviceId?: string | null;
  fingerprintOf: (publicKey: string) => string;
}

/**
 * One row per pairing, in device-id order so the sheet does not reshuffle itself
 * every time a bridge restarts.
 */
export function trustedDeviceRows(
  keys: Record<string, string>,
  options: TrustedDeviceRowOptions,
): TrustedDeviceRow[] {
  const connected = options.connectedDeviceId ?? null;
  return Object.entries(keys)
    .filter(([deviceId, publicKey]) => Boolean(deviceId.trim()) && Boolean(publicKey))
    .map(([deviceId, publicKey]) => ({
      deviceId,
      fingerprint: options.fingerprintOf(publicKey),
      connected: connected !== null && connected === deviceId,
    }))
    .sort((lhs, rhs) =>
      lhs.deviceId < rhs.deviceId ? -1 : lhs.deviceId > rhs.deviceId ? 1 : 0,
    );
}

/** What the UI says after a revoke, so the click has a visible consequence. */
export function revokeSummary(result: { forgotten: boolean; connected: boolean }): string {
  if (!result.forgotten) return "That device is no longer paired.";
  return result.connected
    ? "Removed the device and cut it off. It has to scan a new pairing code."
    : "Removed the device. It has to scan a new pairing code to reconnect.";
}
