// What the phone knows about the Mac it is talking to.
//
// The original settings screen has a Bridge card (version, status, update
// guidance) built from the same account snapshot we already read. Keeping the
// decoding here means the card can be tested without a live session.

export interface PhoneBridgeInfo {
  /** Version of the bridge currently running on the Mac. */
  bridgeVersion: string | null;
  /** Version published as the newest release, when the Mac knows it. */
  latestVersion: string | null;
  /** "macos" | "windows" | "linux" | … as the bridge reported it. */
  hostPlatform: string | null;
  /** "endpoint" | "local" | … when the bridge reports a Codex transport. */
  transportMode: string | null;
  /** True when a newer bridge release is known than the one running. */
  updateAvailable: boolean;
}

export function bridgeInfoFrom(value: unknown): PhoneBridgeInfo {
  const record = recordOf(value);
  const account = recordOf(record?.account) ?? record;
  const bridgeVersion = text(account, ["bridgeVersion", "bridge_version"]);
  const latestVersion = text(account, ["bridgeLatestVersion", "bridge_latest_version"]);
  return {
    bridgeVersion,
    latestVersion,
    hostPlatform: text(account, ["hostPlatform", "host_platform"]),
    transportMode: text(account, ["codexTransportMode", "codex_transport_mode"]),
    updateAvailable: Boolean(bridgeVersion && latestVersion && compareVersions(latestVersion, bridgeVersion) > 0),
  };
}

export function bridgePlatformLabel(platform: string | null): string {
  if (!platform) return "Unknown host";
  switch (platform.toLowerCase()) {
    case "macos":
    case "darwin":
      return "macOS";
    case "windows":
    case "win32":
      return "Windows";
    case "linux":
      return "Linux";
    case "ios":
      return "iOS";
    case "android":
      return "Android";
    default:
      return platform;
  }
}

export function bridgeTransportLabel(mode: string | null): string {
  if (!mode) return "Unknown";
  switch (mode.toLowerCase()) {
    case "endpoint":
      return "Codex app-server";
    case "local":
      return "Local runtime";
    case "opencode":
      return "OpenCode";
    default:
      return mode;
  }
}

/** The card's rows, in the order the settings screen shows them. */
export function bridgeInfoRows(info: PhoneBridgeInfo): { label: string; value: string }[] {
  const rows = [
    { label: "Bridge", value: info.bridgeVersion ?? "Unknown version" },
    { label: "Latest", value: info.latestVersion ?? "Not reported" },
    { label: "Host", value: bridgePlatformLabel(info.hostPlatform) },
    { label: "Codex", value: bridgeTransportLabel(info.transportMode) },
  ];
  if (info.updateAvailable) {
    rows.push({ label: "Update", value: `Bridge ${info.latestVersion} is available` });
  }
  return rows;
}

/** The guidance line under the card. */
export function bridgeUpdateHint(info: PhoneBridgeInfo): string {
  if (info.updateAvailable) {
    return `Update Remodex bridge to ${info.latestVersion} on the Mac, then relaunch it. The phone reconnects on its own.`;
  }
  return "The bridge reports its own version; updates are installed on the Mac.";
}

export function compareVersions(left: string, right: string): number {
  const parse = (value: string): number[] =>
    value
      .trim()
      .replace(/^v/i, "")
      // A prerelease or build tag says nothing about ordering here.
      .split(/[-+]/)[0]
      .split(".")
      .map((part) => Number.parseInt(part, 10))
      .map((part) => (Number.isFinite(part) ? part : 0));
  const a = parse(left);
  const b = parse(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function text(record: Record<string, unknown> | null, keys: string[]): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}
