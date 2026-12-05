// Bridge status publishing with a stale-relay watchdog.
// Mirrors phodex-bridge/src/bridge-status.js: the daemon/menu bar needs an
// honest `connected` flag even when a slept socket silently stops delivering.

export const BRIDGE_STATUS_HEARTBEAT_INTERVAL_MS = 5_000;
// Above the 25s iOS foreground keepalive cadence so normal jitter cannot kill a
// healthy Mac relay socket, while still recovering quickly after sleep/wake.
export const RELAY_WATCHDOG_STALE_AFTER_MS = 45_000;
export const STALE_RELAY_STATUS_MESSAGE = "Relay heartbeat stalled; reconnect pending.";

export interface BridgeStatus {
  state?: string;
  connectionStatus?: string;
  pid?: number | null;
  lastError?: string | null;
  activeDevice?: string | null;
  activePhone?: string | null;
  codexLaunchState?: unknown;
  [key: string]: unknown;
}

export function hasRelayConnectionGoneStale(
  lastActivityAt: number,
  options: { now?: number; staleAfterMs?: number } = {},
): boolean {
  const now = options.now ?? Date.now();
  const staleAfterMs = options.staleAfterMs ?? RELAY_WATCHDOG_STALE_AFTER_MS;
  return Number.isFinite(lastActivityAt)
    && Number.isFinite(now)
    && now - lastActivityAt >= staleAfterMs;
}

/** Downgrades a stale `connected` snapshot so persisted status stays honest. */
export function buildHeartbeatBridgeStatus(
  status: BridgeStatus | null | undefined,
  lastActivityAt: number,
  options: { now?: number; staleAfterMs?: number; staleMessage?: string } = {},
): BridgeStatus | null | undefined {
  if (!status || typeof status !== "object") return status;
  if (status.connectionStatus !== "connected") return status;
  if (!hasRelayConnectionGoneStale(lastActivityAt, options)) return status;
  return {
    ...status,
    connectionStatus: "disconnected",
    lastError: options.staleMessage ?? STALE_RELAY_STATUS_MESSAGE,
  };
}

export interface BridgeStatusPublisherOptions {
  onBridgeStatus?: (status: BridgeStatus) => void;
  getCodexLaunchState?: () => unknown;
  heartbeatIntervalMs?: number;
  now?: () => number;
  schedule?: (callback: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

export interface BridgeStatusHeartbeatOptions {
  shouldPublish?: () => boolean;
  getLastRelayActivityAt?: () => number;
  staleAfterMs?: number;
  staleMessage?: string;
}

export interface BridgeStatusPublisher {
  latest(): BridgeStatus | null;
  publish(status: BridgeStatus): void;
  startHeartbeat(options?: BridgeStatusHeartbeatOptions): void;
  stopHeartbeat(): void;
  isBeating(): boolean;
  tick(): void;
}

export function createBridgeStatusPublisher(
  options: BridgeStatusPublisherOptions = {},
): BridgeStatusPublisher {
  const now = options.now ?? (() => Date.now());
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? BRIDGE_STATUS_HEARTBEAT_INTERVAL_MS;
  const schedule = options.schedule ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const cancel = options.cancel ?? ((handle: unknown) => clearTimeout(handle as number));
  const getCodexLaunchState = options.getCodexLaunchState ?? (() => undefined);

  let lastPublished: BridgeStatus | null = null;
  let timer: unknown = null;
  let heartbeat: BridgeStatusHeartbeatOptions | null = null;

  function emit(status: BridgeStatus): void {
    const next: BridgeStatus = { ...status, codexLaunchState: getCodexLaunchState() };
    lastPublished = next;
    options.onBridgeStatus?.(next);
  }

  function tick(): void {
    if (!lastPublished || !heartbeat) return;
    const shouldPublish = heartbeat.shouldPublish ?? (() => true);
    if (!shouldPublish()) return;
    const lastActivityAt = heartbeat.getLastRelayActivityAt?.() ?? 0;
    options.onBridgeStatus?.(buildHeartbeatBridgeStatus(lastPublished, lastActivityAt, {
      now: now(),
      staleAfterMs: heartbeat.staleAfterMs,
      staleMessage: heartbeat.staleMessage,
    }) ?? lastPublished);
  }

  function startHeartbeat(next: BridgeStatusHeartbeatOptions = {}): void {
    if (timer !== null) return;
    heartbeat = next;
    timer = schedule(tick, heartbeatIntervalMs);
  }

  function stopHeartbeat(): void {
    if (timer === null) return;
    cancel(timer);
    timer = null;
    heartbeat = null;
  }

  return {
    latest: () => lastPublished,
    publish: emit,
    startHeartbeat,
    stopHeartbeat,
    isBeating: () => timer !== null,
    tick,
  };
}
