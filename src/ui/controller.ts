// The window talks to the bridge through this interface, so the same TSX runs
// on a desktop host (real relay + Codex) and headless (preview data).

import type { JsonValue } from "../core/json";
import type { BridgeSnapshot, ThreadSummary } from "./state";
import { normalizeThreadList } from "./state";

import type { TrustedDeviceRow } from "../bridge/trusted-devices";

export interface BridgeControllerSettings {
  relayUrl: string;
  sessionId: string;
  displayName: string;
  workspaceDir: string | null;
}

export interface BridgeController {
  /** True when a real relay + Codex runtime is wired up on this host. */
  readonly live: boolean;
  readonly codexDescription: string;
  settings(): BridgeControllerSettings;
  snapshot(): BridgeSnapshot;
  pairingPayloadText(): string;
  /** Records the task a human opened, so `remodex resume` can reopen it on the Mac. */
  rememberThread(threadId: string, source?: string): void;
  /** Sends `thread/list` (or any read) to app-server; rejected when offline. */
  request(method: string, params?: JsonValue): Promise<JsonValue>;
  listThreads(): Promise<ThreadSummary[]>;
  /** Persists new settings and rebuilds the runtime. */
  updateSettings(next: Partial<BridgeControllerSettings>): Promise<void>;
  /** Restarts the relay connection (new pairing window). */
  restart(): Promise<void>;
  launchAgent(): Promise<{ installed: boolean; loaded: boolean; detail: string }>;
  installLaunchAgent(): Promise<{ installed: boolean; loaded: boolean; detail: string }>;
  removeLaunchAgent(): Promise<{ installed: boolean; loaded: boolean; detail: string }>;
  liveMirrorStatus(): { watching: string[]; lastPollAt: number | null; failures: number };
  /** Phones this Mac trusts; the bridge screen lists them with a Remove action. */
  trustedDevices(): TrustedDeviceRow[];
  forgetTrustedDevice(phoneDeviceId: string): Promise<{ forgotten: boolean; connected: boolean }>;
  stop(): void;
  logLines(): string[];
}

export const PREVIEW_NOTICE =
  "This build is running without relay, process or Codex capabilities, so it is showing a preview instead of the live bridge.";

/** Builds thread summaries from a `thread/list` response. */
export function threadsFromResponse(value: JsonValue, now: number): ThreadSummary[] {
  return normalizeThreadList(value, now);
}

/** Deterministic preview data used where host capabilities are missing. */
export function previewController(): BridgeController {
  const sampleThreads: ThreadSummary[] = [
    {
      id: "thread_preview_1",
      title: "Refactor the secure transport",
      preview: "Split key derivation from envelope framing so both can be tested.",
      cwd: "/Users/dev/Codex/remodex",
      updatedAt: null,
      updatedLabel: "now",
      automationSource: null,
      worktreeOriginPath: null,
      runtimeSettings: null,
    },
    {
      id: "thread_preview_2",
      title: "Review bridge fan-out",
      preview: "Route phone requests to app-server, git and workspace handlers.",
      cwd: "/Users/dev/Codex/remodex",
      updatedAt: null,
      updatedLabel: "today",
      automationSource: "scheduled",
      worktreeOriginPath: null,
      runtimeSettings: null,
    },
  ];
  const settings: BridgeControllerSettings = {
    relayUrl: "wss://relay.remodex.dev",
    sessionId: "previewsession",
    displayName: "Preview Mac",
    workspaceDir: null,
  };
  const log: string[] = ["preview mode: no relay or Codex runtime on this host"];
  return {
    live: false,
    codexDescription: "codex app-server (not started)",
    settings: () => settings,
    snapshot: () => ({
      connectionStatus: "idle",
      encrypted: false,
      phoneDeviceId: null,
      relayUrl: settings.relayUrl,
      sessionId: settings.sessionId,
      lastError: null,
    }),
    rememberThread: () => undefined,
    pairingPayloadText: () =>
      JSON.stringify({
        v: 2,
        relay: settings.relayUrl,
        sessionId: settings.sessionId,
        macDeviceId: "dev_preview",
        macIdentityPublicKey: "preview-public-key",
        expiresAt: 0,
        displayName: settings.displayName,
      }),
    request: (method) => Promise.reject(new Error(`${method} needs the live bridge.`)),
    listThreads: () => Promise.resolve(sampleThreads.map((thread) => ({ ...thread }))),
    updateSettings: (next) => {
      Object.assign(settings, next);
      log.push(`settings updated: ${Object.keys(next).join(", ")}`);
      return Promise.resolve();
    },
    restart: () => Promise.resolve(),
    launchAgent: async () => ({ installed: false, loaded: false, detail: "Login agent needs the live bridge." }),
    installLaunchAgent: async () => ({ installed: false, loaded: false, detail: "Login agent needs the live bridge." }),
    removeLaunchAgent: async () => ({ installed: false, loaded: false, detail: "Login agent needs the live bridge." }),
    liveMirrorStatus: () => ({ watching: [], lastPollAt: null, failures: 0 }),
    trustedDevices: () => [
      { deviceId: "dev_preview1", fingerprint: "9F3C-1D20", connected: true },
    ],
    forgetTrustedDevice: () => Promise.resolve({ forgotten: true, connected: false }),
    stop: () => {},
    logLines: () => log.slice(),
  };
}
