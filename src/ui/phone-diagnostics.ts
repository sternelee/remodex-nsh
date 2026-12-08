// What "About" shows and what a bug report needs.
//
// The original app put a link list here (support chat, privacy policy, terms)
// pointing at its hosted site. This build is local-first, so the card explains
// how the pairing works instead, and offers the one thing a user can actually
// paste into a report: a diagnostics blob with no secrets in it.

/** Kept in step with `nsh.json` and `PHONE_CLIENT_VERSION`; the CLI reads its own copy from Cargo. */
export const APP_VERSION = "4.0.0";

export interface DiagnosticsInput {
  appVersion: string;
  /** This phone's pairing id; shortened, it is not a secret but it is not needed whole. */
  phoneDeviceId: string | null;
  macDeviceId: string | null;
  macDisplayName: string | null;
  bridgeVersion: string | null;
  codexTransportMode: string | null;
  connectionState: string;
  relayUrl: string | null;
  trustedMacCount: number;
  lastError: string | null;
  platform: string;
}

/** The pairing story in three lines; shown when a user taps "How Remodex works". */
export const HOW_IT_WORKS: string[] = [
  "Your Mac runs Codex. This phone is a remote control for it: no account, no cloud copy of your code.",
  "Pairing swaps two public keys once. Everything after that is encrypted end to end — the relay only forwards bytes it cannot read.",
  "Trust is per phone and revocable: forget a phone on the Mac and it has to scan a new code.",
];

export function shortDeviceId(value: string | null | undefined): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return "unknown";
  if (trimmed.length <= 12) return trimmed;
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

/** A relay URL reduced to its host, so a report never carries a session id. */
export function relayHostOf(relayUrl: string | null | undefined): string | null {
  const trimmed = (relayUrl ?? "").trim();
  if (!trimmed) return null;
  const withoutScheme = trimmed.replace(/^(wss?|https?):\/\//i, "");
  const host = withoutScheme.split("/")[0]?.trim();
  return host ? host : null;
}

/**
 * `key: value` lines, one per fact. Empty values are skipped rather than printed
 * as "unknown", so a report reads like a short list of what was actually known.
 */
export function diagnosticsReport(input: DiagnosticsInput): string {
  const rows: Array<[string, string | null]> = [
    ["app", input.appVersion],
    ["platform", input.platform],
    ["connection", input.connectionState],
    ["phone", shortDeviceId(input.phoneDeviceId)],
    ["mac", input.macDisplayName?.trim() || shortDeviceId(input.macDeviceId)],
    ["bridge", input.bridgeVersion],
    ["codex transport", input.codexTransportMode],
    ["relay", relayHostOf(input.relayUrl)],
    ["trusted macs", String(input.trustedMacCount)],
    ["last error", input.lastError?.trim() || null],
  ];
  return rows
    .filter(([, value]) => value !== null && value !== "" && value !== "unknown")
    .map(([label, value]) => `${label}: ${value}`)
    .join("\n");
}
