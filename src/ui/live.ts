// Wraps the desktop bridge runtime in the window's controller interface.

import type { JsonValue } from "../core/json";
import type { BridgeController, BridgeControllerSettings } from "./controller";
import { threadsFromResponse } from "./controller";
import type { BridgeSnapshot, ThreadSummary } from "./state";
import { recentLogLines, stampLogLine } from "./state";
import { desktopDataDir, saveSettings, startDesktopBridge } from "../bridge/desktop";
import type { DesktopBridge, DesktopSettings } from "../bridge/desktop";
import { revokeSummary } from "../bridge/trusted-devices";
import type { TrustedDeviceRow } from "../bridge/trusted-devices";

const MAX_LOG_LINES = 200;

/** Starts the real bridge, returning null when this host lacks the capabilities. */
export async function createLiveController(): Promise<BridgeController | null> {
  const log: string[] = [];

  function pushLog(message: string): void {
    log.push(stampLogLine(message, Date.now()));
    if (log.length > MAX_LOG_LINES) log.splice(0, log.length - MAX_LOG_LINES);
  }

  let current: DesktopBridge | null = null;
  let settings: DesktopSettings | null = null;

  async function boot(overrides?: Partial<DesktopSettings>): Promise<DesktopBridge | null> {
    try {
      const bridge = await startDesktopBridge({
        settings: overrides && settings ? { ...settings, ...overrides } : undefined,
        onSecureError: (code: string, message: string) => {
          pushLog(`secure error ${code}: ${message}`);
        },
      });
      settings = { ...bridge.settings };
      pushLog(`bridge started for session ${bridge.settings.sessionId}`);
      pushLog(`codex launcher: ${bridge.codexDescription}`);
      return bridge;
    } catch (error) {
      pushLog(`bridge unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  current = await boot();
  if (!current || !settings) return null;

  const controller: BridgeController = {
    live: true,
    get codexDescription() {
      return current?.codexDescription ?? "codex app-server (not started)";
    },
    settings(): BridgeControllerSettings {
      const active = settings;
      return {
        relayUrl: active?.relayUrl ?? "",
        sessionId: active?.sessionId ?? "",
        displayName: active?.displayName ?? "",
        workspaceDir: active?.workspaceDir ?? null,
      };
    },
    snapshot(): BridgeSnapshot {
      if (!current) {
        return { connectionStatus: "disconnected", encrypted: false, lastError: "bridge stopped" };
      }
      const status = current.session.status();
      return {
        connectionStatus: status.connectionStatus,
        encrypted: current.session.isEncrypted(),
        phoneDeviceId: typeof status.phoneDeviceId === "string" ? status.phoneDeviceId : null,
        relayUrl: settings ? settings.relayUrl : null,
        sessionId: settings ? settings.sessionId : null,
        lastError: typeof status.lastError === "string" ? status.lastError : null,
        codexLaunchState: typeof status.codexLaunchState === "string" ? status.codexLaunchState : null,
      };
    },
    pairingPayloadText: () => {
      const text = current?.session.pairingPayloadText() ?? "";
      // Keep the CLI's file in step with the window the user is looking at.
      if (text) void current?.rememberPairingState(text);
      return text;
    },
    rememberThread: (threadId: string, source?: string) => {
      void current?.rememberThread(threadId, source);
    },
    request(method: string, params?: JsonValue): Promise<JsonValue> {
      if (!current) return Promise.reject(new Error("The bridge is not running."));
      return current.session.codexRequest(method, params);
    },
    async listThreads(): Promise<ThreadSummary[]> {
      if (!current) return [];
      const response = await current.session.codexRequest("thread/list", {});
      return threadsFromResponse(response, Date.now());
    },
    async updateSettings(next: Partial<BridgeControllerSettings>): Promise<void> {
      const active = settings;
      if (!active) return;
      const merged: DesktopSettings = {
        relayUrl: next.relayUrl ?? active.relayUrl,
        sessionId: next.sessionId ?? active.sessionId,
        displayName: next.displayName ?? active.displayName,
        workspaceDir: next.workspaceDir === undefined ? active.workspaceDir : next.workspaceDir,
      };
      const needsRestart = merged.relayUrl !== active.relayUrl || merged.sessionId !== active.sessionId;
      settings = merged;
      await saveSettings(desktopDataDir(), merged);
      pushLog("settings saved");
      if (needsRestart) await controller.restart();
    },
    async restart(): Promise<void> {
      pushLog("restarting the bridge");
      current?.stop();
      current = await boot();
      if (!current) pushLog("restart failed");
    },
    async launchAgent(): Promise<{ installed: boolean; loaded: boolean; detail: string }> {
      const active = current;
      if (!active) return { installed: false, loaded: false, detail: "The bridge is not running." };
      const status = await active.launchAgentStatus();
      return { installed: status.installed, loaded: status.loaded, detail: status.detail };
    },
    async installLaunchAgent(): Promise<{ installed: boolean; loaded: boolean; detail: string }> {
      const active = current;
      if (!active) return { installed: false, loaded: false, detail: "The bridge is not running." };
      const status = await active.installLaunchAgent();
      pushLog(`launch agent installed at ${status.plistPath}`);
      return { installed: status.installed, loaded: status.loaded, detail: status.detail };
    },
    async removeLaunchAgent(): Promise<{ installed: boolean; loaded: boolean; detail: string }> {
      const active = current;
      if (!active) return { installed: false, loaded: false, detail: "The bridge is not running." };
      const status = await active.removeLaunchAgent();
      pushLog("launch agent removed");
      return { installed: status.installed, loaded: status.loaded, detail: status.detail };
    },
    liveMirrorStatus(): { watching: string[]; lastPollAt: number | null; failures: number } {
      return current?.liveMirrorStatus() ?? { watching: [], lastPollAt: null, failures: 0 };
    },
    trustedDevices(): TrustedDeviceRow[] {
      return current?.trustedDevices() ?? [];
    },
    async forgetTrustedDevice(phoneDeviceId: string): Promise<{ forgotten: boolean; connected: boolean }> {
      const active = current;
      if (!active) return { forgotten: false, connected: false };
      const outcome = await active.forgetTrustedDevice(phoneDeviceId);
      pushLog(revokeSummary(outcome));
      return outcome;
    },
    stop(): void {
      current?.stop();
      current = null;
    },
    logLines(): string[] {
      return recentLogLines(log, MAX_LOG_LINES);
    },
  };

  return controller;
}
