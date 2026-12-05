// Codex app-server transport.
//
// The bridge speaks JSON-lines to `codex app-server` over a child process's
// stdio. Everything here is transport-only: framing, launch planning, error
// shaping. The process API is injected so the whole module can be exercised in
// headless tests, where nsh exposes no processes at all.

import type { JsonValue } from "../core/json";

/** One candidate way to launch Codex. */
export interface LaunchPlan {
  command: string;
  args: string[];
  /** Human-readable form used in logs and failure messages. */
  description: string;
}

/** The subset of a child process this transport relies on. */
export interface CodexProcess {
  write(text: string): void;
  kill(): void;
  onStdout(handler: (line: string) => void): void;
  onStderr(handler: (chunk: string) => void): void;
  onExit(handler: (result: { code: number | null; signal?: string | null; error?: string | null }) => void): void;
}

export type CodexSpawn = (plan: LaunchPlan) => CodexProcess;

export interface CodexTransport {
  readonly mode: "spawn" | "endpoint";
  /** Describes the active launch command. */
  describe(): string;
  send(message: string): void;
  onMessage(handler: (line: string) => void): void;
  onError(handler: (error: Error) => void): void;
  onStarted(handler: () => void): void;
  onClose(handler: (code: number | null, signal: string | null) => void): void;
  shutdown(): void;
  /** True after a launch attempt started and before shutdown. */
  isRunning(): boolean;
}

/** `-c thread_unload_delay_secs=1` keeps Codex from holding unsubscribed threads. */
export const LOCAL_APP_SERVER_ARGS = ["app-server", "-c", "thread_unload_delay_secs=1"];

const STDERR_TAIL_LIMIT = 4096;

/** Keeps the last `limit` characters of accumulated stderr. */
export function appendOutputBuffer(existing: string, chunk: string, limit = STDERR_TAIL_LIMIT): string {
  if (!chunk) return existing;
  const combined = existing + chunk;
  return combined.length > limit ? combined.slice(combined.length - limit) : combined;
}

/**
 * Builds the ordered launch plans for the local app-server. A bundled desktop
 * binary is only appended when the caller can prove it exists.
 */
export function createCodexLaunchPlans({
  platform,
  appPath = "",
  homeDir = "",
  exists = () => false,
}: {
  platform: string;
  appPath?: string;
  homeDir?: string;
  exists?: (path: string) => boolean;
}): LaunchPlan[] {
  const isWindows = platform === "windows" || platform === "win32";
  if (isWindows) {
    const comSpec = "cmd.exe";
    const inner = ["codex", ...LOCAL_APP_SERVER_ARGS].join(" ");
    return [{ command: comSpec, args: ["/d", "/c", inner], description: "`cmd.exe /d /c codex app-server`" }];
  }

  const plans: LaunchPlan[] = [
    { command: "codex", args: [...LOCAL_APP_SERVER_ARGS], description: "`codex app-server`" },
  ];

  const bundled = resolveBundledCodexCommand({ appPath, homeDir, platform, exists });
  if (bundled) {
    plans.push({
      command: bundled,
      args: [...LOCAL_APP_SERVER_ARGS],
      description: `\`${bundled} app-server\``,
    });
  }
  return plans;
}

/**
 * Locates the Codex binary shipped inside the desktop app, which is the only
 * reliable fallback for launchd/daemon environments where the shell PATH is thin.
 */
export function resolveBundledCodexCommand({
  appPath = "",
  homeDir = "",
  platform,
  exists,
}: {
  appPath?: string;
  homeDir?: string;
  platform: string;
  exists: (path: string) => boolean;
}): string {
  if (!homeDir) return "";
  const appCandidates: string[] = [];
  if (appPath) appCandidates.push(appPath);
  if (platform === "macos" || platform === "darwin") {
    appCandidates.push("/Applications/Codex.app", `${homeDir}/Applications/Codex.app`);
  }
  for (const candidate of appCandidates) {
    const binary = candidate.endsWith(".app")
      ? `${candidate}/Contents/Resources/codex`
      : `${candidate}/codex`;
    if (exists(binary)) return binary;
  }
  return "";
}

/** Pulls `Missing environment variable: NAME` out of a Codex/toolchain error. */
export function extractMissingEnvironmentVariable(reason: string): string {
  const match = /Missing environment variable[: ]+(\w+)/.exec(reason || "");
  return match ? match[1] : "";
}

/** Shapes a launch failure the way the bridge logs it to users. */
export function formatCodexLaunchFailure({
  description,
  reason,
  stderrTail = "",
}: {
  description: string;
  reason: string;
  stderrTail?: string;
}): string {
  const missingEnvVar = extractMissingEnvironmentVariable(reason) || extractMissingEnvironmentVariable(stderrTail);
  const lines = [`Codex launcher \`${description.replace(/`/g, "")}\` failed: ${reason}`];
  const tail = stderrTail.trim();
  if (tail) lines.push(`Codex stderr: ${tail}`);
  if (missingEnvVar) {
    lines.push(`The Codex CLI needs the ${missingEnvVar} environment variable.`);
  }
  if (/not logged in|login required|401|unauthorized/i.test(`${reason} ${stderrTail}`)) {
    lines.push("Run `codex login` in a terminal, then restart the bridge.");
  }
  return lines.join("\n");
}

/** True for stdin EPIPE noise that only appears while shutting down. */
export function isIgnorableStdinShutdownError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return code === "EPIPE" || /EPIPE|broken pipe|write after end/i.test(message);
}

/**
 * Spawns `codex app-server`, retrying once with the bundled desktop binary when
 * the shell-visible command is missing.
 */
export function createSpawnTransport({
  plans,
  spawn,
}: {
  plans: LaunchPlan[];
  spawn: CodexSpawn;
}): CodexTransport {
  let launchIndex = -1;
  let activePlan: LaunchPlan | null = null;
  let child: CodexProcess | null = null;
  let stderrBuffer = "";
  let didRequestShutdown = false;
  let didReportError = false;
  let running = false;
  let messageHandler: ((line: string) => void) | null = null;
  let errorHandler: ((error: Error) => void) | null = null;
  let startedHandler: (() => void) | null = null;
  let closeHandler: ((code: number | null, signal: string | null) => void) | null = null;

  function spawnNextLaunch(): boolean {
    launchIndex += 1;
    activePlan = plans[launchIndex] ?? null;
    if (!activePlan) return false;
    stderrBuffer = "";
    let spawned: CodexProcess;
    try {
      spawned = spawn(activePlan);
    } catch (error) {
      // A missing shell command surfaces synchronously; keep the fallback plan.
      if (launchIndex + 1 < plans.length) return spawnNextLaunch();
      didReportError = true;
      reportError(new Error(formatCodexLaunchFailure({
        description: activePlan.description,
        reason: error instanceof Error ? error.message : String(error),
      })));
      return false;
    }
    child = spawned;
    attach(spawned, activePlan);
    return true;
  }

  function attach(spawned: CodexProcess, plan: LaunchPlan): void {
    running = true;
    startedHandler?.();
    spawned.onStdout((line) => {
      if (spawned !== child) return;
      const trimmed = line.trim();
      if (trimmed) messageHandler?.(trimmed);
    });
    spawned.onStderr((chunk) => {
      if (spawned !== child) return;
      stderrBuffer = appendOutputBuffer(stderrBuffer, chunk);
    });
    spawned.onExit(({ code, signal, error }) => {
      if (spawned !== child) return;
      running = false;
      if (didRequestShutdown) {
        closeHandler?.(code ?? null, signal ?? null);
        return;
      }
      if (error) {
        didReportError = true;
        reportError(new Error(formatCodexLaunchFailure({
          description: plan.description,
          reason: error,
          stderrTail: stderrBuffer,
        })));
        return;
      }
      if (!didReportError && (code ?? 0) !== 0) {
        didReportError = true;
        reportError(new Error(formatCodexLaunchFailure({
          description: plan.description,
          reason: `exit code ${code ?? "unknown"}${signal ? ` (${signal})` : ""}`,
          stderrTail: stderrBuffer,
        })));
        return;
      }
      closeHandler?.(code ?? null, signal ?? null);
    });
  }

  function reportError(error: Error): void {
    if (!errorHandler) return;
    errorHandler(error);
  }

  if (!spawnNextLaunch()) {
    // Every plan failed synchronously; reportError already carried the reason.
  }

  return {
    mode: "spawn",
    describe() {
      return activePlan?.description ?? plans[0]?.description ?? "`codex app-server`";
    },
    send(message) {
      if (!child) return;
      try {
        child.write(message.endsWith("\n") ? message : `${message}\n`);
      } catch (error) {
        if (isIgnorableStdinShutdownError(error)) return;
        throw error;
      }
    },
    onMessage(handler) {
      messageHandler = handler;
    },
    onError(handler) {
      errorHandler = handler;
    },
    onStarted(handler) {
      startedHandler = handler;
    },
    onClose(handler) {
      closeHandler = handler;
    },
    isRunning() {
      return running;
    },
    shutdown() {
      didRequestShutdown = true;
      running = false;
      child?.kill();
    },
  };
}
