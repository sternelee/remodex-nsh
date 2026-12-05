// Mirrors phodex-bridge/src/macos-launch-agent.js: a LaunchAgent that keeps the
// bridge running after the window closes, which is what `remodex up` installs.

import { joinPath } from "../core/paths";

export const LAUNCH_AGENT_LABEL = "dev.remodex.bridge";
export const LAUNCH_AGENT_PLIST_NAME = `${LAUNCH_AGENT_LABEL}.plist`;
export const LAUNCH_AGENT_LOG_FILE_NAME = "remodex.log";

export interface LaunchAgentRunner {
  run(command: string, args: string[], options?: { timeoutMs?: number }): Promise<{ code: number; stdout: string; stderr: string }>;
}

export interface LaunchAgentFileSystem {
  writeFile(path: string, text: string): Promise<void>;
  readFile(path: string): Promise<string>;
  removeFile(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  mkdir(path: string): Promise<void>;
}

export interface LaunchAgentOptions {
  homeDir: string;
  /** Absolute path to the bridge executable that launchd should start. */
  programPath: string;
  programArguments?: string[];
  workingDirectory?: string;
  environment?: Record<string, string>;
  keepAlive?: boolean;
  runAtLoad?: boolean;
  /** launchd user domain id; defaults to 501 (the first interactive user). */
  uid?: number;
  runner: LaunchAgentRunner;
  files: LaunchAgentFileSystem;
}

export interface LaunchAgentStatus {
  installed: boolean;
  loaded: boolean;
  plistPath: string;
  logPath: string;
  detail: string;
}

export function launchAgentPlistPath(homeDir: string): string {
  return joinPath(homeDir, "Library", "LaunchAgents", LAUNCH_AGENT_PLIST_NAME);
}

export function launchAgentLogPath(homeDir: string): string {
  return joinPath(homeDir, "Library", "Logs", LAUNCH_AGENT_LOG_FILE_NAME);
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Builds the plist launchd reads; exported so the shape is testable. */
export function buildLaunchAgentPlist(options: {
  programPath: string;
  programArguments?: string[];
  workingDirectory?: string;
  environment?: Record<string, string>;
  keepAlive?: boolean;
  runAtLoad?: boolean;
  homeDir: string;
}): string {
  const args = [options.programPath, ...(options.programArguments ?? [])];
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${LAUNCH_AGENT_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...args.map((argument) => `    <string>${xmlEscape(argument)}</string>`),
    "  </array>",
  ];
  if (options.workingDirectory) {
    lines.push("  <key>WorkingDirectory</key>", `  <string>${xmlEscape(options.workingDirectory)}</string>`);
  }
  const envKeys = Object.keys(options.environment ?? {}).sort();
  if (envKeys.length) {
    lines.push("  <key>EnvironmentVariables</key>", "  <dict>");
    for (const key of envKeys) {
      lines.push(`    <key>${xmlEscape(key)}</key>`, `    <string>${xmlEscape((options.environment ?? {})[key] ?? "")}</string>`);
    }
    lines.push("  </dict>");
  }
  lines.push(
    "  <key>RunAtLoad</key>",
    `  <${options.runAtLoad === false ? "false" : "true"}/>`,
    "  <key>KeepAlive</key>",
    options.keepAlive === false ? "  <false/>" : "  <true/>",
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(launchAgentLogPath(options.homeDir))}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(launchAgentLogPath(options.homeDir))}</string>`,
    "</dict>",
    "</plist>",
    "",
  );
  return lines.join("\n");
}

export interface LaunchAgentOperations {
  plistPath(): string;
  logPath(): string;
  install(): Promise<LaunchAgentStatus>;
  uninstall(): Promise<LaunchAgentStatus>;
  status(): Promise<LaunchAgentStatus>;
  start(): Promise<LaunchAgentStatus>;
  stop(): Promise<LaunchAgentStatus>;
}

export function createLaunchAgentOperations(options: LaunchAgentOptions): LaunchAgentOperations {
  const plistPath = launchAgentPlistPath(options.homeDir);
  const logPath = launchAgentLogPath(options.homeDir);
  const domain = `gui/${options.uid ?? 501}`;

  async function load(): Promise<void> {
    // Modern launchd: bootstrap the per-user domain; fall back to legacy load.
    const boot = await options.runner.run("launchctl", ["bootstrap", domain, plistPath], { timeoutMs: 10_000 });
    if (boot.code === 0) return;
    await options.runner.run("launchctl", ["load", "-w", plistPath], { timeoutMs: 10_000 });
  }

  async function unload(): Promise<void> {
    const boot = await options.runner.run("launchctl", ["bootout", domain, plistPath], { timeoutMs: 10_000 });
    if (boot.code === 0) return;
    await options.runner.run("launchctl", ["unload", "-w", plistPath], { timeoutMs: 10_000 });
  }

  async function status(): Promise<LaunchAgentStatus> {
    const installed = await options.files.exists(plistPath);
    const listed = await options.runner.run("launchctl", ["list"], { timeoutMs: 10_000 });
    const loaded = listed.stdout.split("\n").some((line) => line.includes(LAUNCH_AGENT_LABEL));
    return {
      installed,
      loaded,
      plistPath,
      logPath,
      detail: loaded
        ? "The bridge starts at login and restarts if it exits."
        : installed
          ? "The LaunchAgent is installed but not loaded; run start to load it."
          : "No LaunchAgent is installed; the bridge only runs while the window is open.",
    };
  }

  return {
    plistPath: () => plistPath,
    logPath: () => logPath,
    async install() {
      await options.files.mkdir(joinPath(options.homeDir, "Library", "LaunchAgents"));
      await options.files.mkdir(joinPath(options.homeDir, "Library", "Logs"));
      await options.files.writeFile(
        plistPath,
        buildLaunchAgentPlist({
          programPath: options.programPath,
          programArguments: options.programArguments,
          workingDirectory: options.workingDirectory,
          environment: options.environment,
          keepAlive: options.keepAlive,
          runAtLoad: options.runAtLoad,
          homeDir: options.homeDir,
        }),
      );
      await load();
      return status();
    },
    async uninstall() {
      if (await options.files.exists(plistPath)) {
        await unload();
        await options.files.removeFile(plistPath);
      }
      return status();
    },
    status,
    async start() {
      await load();
      return status();
    },
    async stop() {
      await unload();
      return status();
    },
  };
}
