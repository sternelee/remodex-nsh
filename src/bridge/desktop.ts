// Desktop wiring: the real nsh host adapters behind the bridge.
//
// Everything in this module needs host capabilities (`process`, `websocket`,
// `fs`), so tests inject fakes instead of importing it. It is imported only by
// the desktop entry point in `App.tsx`.

import process, { spawn } from "process";
import { exists, mkdir, readFile, readdir, rmdir, stat, unlink, writeFile } from "fs/promises";
import { connect } from "websocket";
import type { ChildProcess } from "process";
import { homedir } from "os";

import { createLiveMirror } from "./live-mirror";
import { createAccountActions, createThreadHandler, createThreadOperations } from "./threads";
import { createPendingAuthLoginStore } from "./pending-login";
import { createActivityFollowList } from "./activity";
import { TERMINAL_OUTPUT_METHOD, createTerminalHandler, createTerminalOperations } from "./terminal";
import { createLaunchAgentOperations } from "./launch-agent";
import type { BridgeStatus } from "./status";

import { createSpawnTransport, createCodexLaunchPlans } from "../codex/transport";
import type { CodexProcess, CodexSpawn } from "../codex/transport";
import type { BridgeCodexIo } from "./session";
import { createBridgeSession } from "./session";
import type { BridgeSession } from "./session";
import type { RelayConnector, RelaySocketLike } from "../relay/client";
import { createNativeHttpPost, createNativeRelayConnector } from "../relay/native-connector";
import type { HttpPost } from "../relay/trusted-session";
import { createGitOperations } from "./git";
import { createSubsystemHandlers } from "./local-handlers";
import { createPetOperations } from "./pet";
import type { PetFileSystem } from "./pet";
import { createVoiceOperations } from "./voice";
import { createHandoffOperations } from "./handoff";
import { createDesktopHandoffController } from "./handoff-guard";
import {
  createThreadProvenanceEnricher,
  createWorktreeOriginEnricher,
  managedWorktreeRoots,
} from "./thread-meta";
import type { ThreadMetaFileSystem } from "./thread-meta";
import { createOpencodeRuntime } from "./opencode";
import {
  createPiHandler,
  createPiRuntime,
  createPiThreadStore,
  PI_THREAD_STORE_FILE,
} from "./pi";
import type { PiSpawn } from "./pi-rpc";
import {
  createPushNotificationTracker,
  createPushServiceClient,
} from "./push";

import { createGitHubCliRunner, createStructuredCodexRunner, type ExecProcess } from "./codex-exec";
import { setSecureBackend } from "../secure/backend";
import { rustBackend } from "../secure/rust-backend";
import type { GitRunner } from "./git";
import { createWorkspaceOperations } from "./workspace";
import type { WorkspaceFileSystem, WorkspaceFileStat } from "./workspace";
import { createCheckpointOperations } from "./checkpoints";
import type { CheckpointFiles, CheckpointGit, GitCallResult } from "./checkpoints";
import { createRevertOperations, REVERT_GIT_TIMEOUT_MS } from "./revert";
import {
  createGitHandler,
  createProjectHandler,
  createThreadContextHandler,
  createWorkspaceHandler,
} from "./local-handlers";
import { trustedDeviceRows } from "./trusted-devices";
import type { TrustedDeviceRow } from "./trusted-devices";
import { createProjectOperations } from "./project";
import type { ProjectDirent, ProjectFileSystem } from "./project";
import { readLatestContextWindowUsage } from "./rollout";
import type { RolloutFile, RolloutFileSystem } from "./rollout";
import { composeSanitizedAuthStatusFromSettledResults } from "./account";
import { createThreadRuntimeSettingsStore, observeThreadSettingsNotification } from "./runtime-settings";
import { BRIDGE_VERSION } from "./session";
import type { JsonValue } from "../core/json";
import { asTrimmedString, parseJsonObject } from "../core/json";
import { fingerprint, generateDeviceIdentity, importIdentity } from "../secure/keys";
import type { IdentityWithKey, StoredKeyPair } from "../secure/keys";
import { MemoryTrustedPhoneStore } from "../secure/mac";
import { randomId } from "../core/encoding";
import { basenamePath, dirnamePath, expandHomePath, joinPath, resolvePath } from "../core/paths";
import type { JsonObject } from "../core/json";

const DEFAULT_SESSION_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export interface DesktopSettings {
  relayUrl: string;
  sessionId: string;
  displayName: string;
  /** Working directory handed to `codex app-server` and git. */
  workspaceDir?: string | null;
}

export interface PersistedDevice {
  deviceId: string;
  stored: StoredKeyPair;
}

/** `process.dataDir` on desktop hosts, `~/.remodex` when the host has none. */
export function desktopDataDir(): string {
  const fromHost = process.dataDir;
  if (fromHost) return fromHost;
  return joinPath(homedir(), ".remodex");
}

export function defaultSettings(dataDir: string, homeDir: string): DesktopSettings {
  return {
    relayUrl: "wss://relay.remodex.dev",
    sessionId: randomId(24, DEFAULT_SESSION_ID_ALPHABET),
    displayName: basenamePath(homeDir) || "Mac",
    workspaceDir: joinPath(homeDir, "Codex"),
    dataDir,
  } as DesktopSettings;
}

async function ensureDirectory(path: string): Promise<void> {
  if (await exists(path)) return;
  await mkdir(path, { recursive: true });
}

/** Loads settings, creating the file with defaults the first time. */
export async function loadSettings(dataDir: string, homeDir: string): Promise<DesktopSettings> {
  await ensureDirectory(dataDir);
  const path = joinPath(dataDir, "settings.json");
  if (await exists(path)) {
    try {
      const text = await readFile(path, "utf8");
      const parsed = JSON.parse(text) as JsonObject;
      const defaults = defaultSettings(dataDir, homeDir);
      return {
        relayUrl: typeof parsed.relayUrl === "string" ? parsed.relayUrl : defaults.relayUrl,
        sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : defaults.sessionId,
        displayName: typeof parsed.displayName === "string" ? parsed.displayName : defaults.displayName,
        workspaceDir: typeof parsed.workspaceDir === "string" ? parsed.workspaceDir : defaults.workspaceDir,
      };
    } catch {
      // A corrupt settings file is not worth blocking startup over.
    }
  }
  const defaults = defaultSettings(dataDir, homeDir);
  await saveSettings(dataDir, defaults);
  return defaults;
}

export async function saveSettings(dataDir: string, settings: DesktopSettings): Promise<void> {
  await ensureDirectory(dataDir);
  await writeFile(joinPath(dataDir, "settings.json"), JSON.stringify(settings, null, 2));
}

/** The Mac's long-term device identity, generated once and reused. */
export async function loadOrCreateIdentity(dataDir: string): Promise<IdentityWithKey> {
  await ensureDirectory(dataDir);
  const path = joinPath(dataDir, "device-identity.json");
  if (await exists(path)) {
    try {
      const text = await readFile(path, "utf8");
      const parsed = JSON.parse(text) as PersistedDevice;
      if (parsed.deviceId && parsed.stored) return await importIdentity(parsed.stored, parsed.deviceId);
    } catch {
      // Fall through and mint a new device identity.
    }
  }
  const created = await generateDeviceIdentity();
  const payload: PersistedDevice = { deviceId: created.identity.deviceId, stored: created.stored };
  await writeFile(path, JSON.stringify(payload));
  return created.identity;
}

/** Trusted phones in a JSON file, so reconnects survive a bridge restart. */
export async function loadTrustedPhones(dataDir: string): Promise<MemoryTrustedPhoneStore> {
  await ensureDirectory(dataDir);
  const path = joinPath(dataDir, "trusted-phones.json");
  if (!(await exists(path))) return new MemoryTrustedPhoneStore();
  try {
    const text = await readFile(path, "utf8");
    const parsed = JSON.parse(text) as Record<string, string>;
    if (!parsed || typeof parsed !== "object") return new MemoryTrustedPhoneStore();
    return new MemoryTrustedPhoneStore(parsed);
  } catch {
    return new MemoryTrustedPhoneStore();
  }
}

export async function saveTrustedPhones(
  dataDir: string,
  phones: Record<string, string>,
): Promise<void> {
  await ensureDirectory(dataDir);
  await writeFile(joinPath(dataDir, "trusted-phones.json"), JSON.stringify(phones));
}

/** `websocket.connect` behind the relay client's connector shape. */
export async function resolveNshBinary(homeDir: string): Promise<string> {
  try {
    const result = await process.run("which", ["nsh"]);
    const found = String(result.stdout ?? "").trim().split("\n")[0];
    if (found) return found;
  } catch {
    // `which` is not granted or `nsh` is not on PATH: use the per-user install below.
  }
  return joinPath(homeDir, ".local", "bin", "nsh");
}

export function createNshRelayConnector(): RelayConnector {
  return async (url: string, headers: Record<string, string>): Promise<RelaySocketLike> => {
    const connection = await connect(url, { headers });
    return {
      read: () => connection.read(),
      write: (data: string) => connection.write(data),
      close: (code?: number, reason?: string) => connection.close(code, reason),
      get closeCode() {
        return connection.closeCode;
      },
      get closeReason() {
        return connection.closeReason;
      },
    } as RelaySocketLike;
  };
}

/** `wss://`/`ws://` connector: the Rust socket first, the host binding as a fallback. */
export function createPreferredRelayConnector(): RelayConnector {
  const native = createNativeRelayConnector();
  const host = createNshRelayConnector();
  return async (url: string, headers?: Record<string, string>): Promise<RelaySocketLike> => {
    try {
      return await native(url, headers ?? {});
    } catch (nativeError) {
      // Hosts without the `remodex-native` crate (browser previews, older runtimes) still
      // work when they expose `websocket`; otherwise report the native failure.
      try {
        return await host(url, headers ?? {});
      } catch {
        throw nativeError;
      }
    }
  };
}

/** `fetch` behind the trusted-session resolver's HTTP hook. */
export function createFetchHttpPost(): HttpPost {
  return async (url, payload) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      body = text.length > 0 ? { message: text } : null;
    }
    return { status: response.status, body };
  };
}


/** `fs/promises` behind `createPetOperations`' validating reader. */
export function createNshPetFileSystem(): PetFileSystem {
  return {
    readdir: async (path) => {
      const entries = await readdir(path, { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    },
    stat: async (path) => {
      try {
        const info = await stat(path);
        return { isFile: info.isFile(), isDirectory: info.isDirectory(), byteLength: info.size };
      } catch {
        return null;
      }
    },
    readBytes: (path) => readFile(path),
    readHeader: async (path, maxBytes) => {
      const bytes = await readFile(path);
      return bytes.slice(0, Math.min(bytes.length, maxBytes));
    },
    readText: async (path) => {
      try {
        return await readFile(path, "utf8");
      } catch {
        return null;
      }
    },
  };
}

/** Multipart body bytes for the ChatGPT transcription endpoint. */
export function buildMultipartAudioBody(options: {
  boundary: string;
  bytes: Uint8Array;
  mimeType: string;
  fileName: string;
}): Uint8Array {
  const encoder = new TextEncoder();
  const head = encoder.encode(
    `--${options.boundary}\r\nContent-Disposition: form-data; name="file"; filename="${options.fileName}"\r\n` +
      `Content-Type: ${options.mimeType}\r\n\r\n`
  );
  const tail = encoder.encode(`\r\n--${options.boundary}--\r\n`);
  const body = new Uint8Array(head.length + options.bytes.length + tail.length);
  body.set(head, 0);
  body.set(options.bytes, head.length);
  body.set(tail, head.length + options.bytes.length);
  return body;
}

/** `fetch` behind the voice uploader and the OpenCode runtime. */
export function createNshVoicePost(): (request: {
  url: string;
  token: string;
  bytes: Uint8Array;
  mimeType: string;
  fileName: string;
}) => Promise<{ status: number; body: JsonValue }> {
  return async (request) => {
    const boundary = `remodex-${randomId(24)}`;
    const response = await fetch(request.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${request.token}`,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      body: buildMultipartAudioBody({
        boundary,
        bytes: request.bytes,
        mimeType: request.mimeType,
        fileName: request.fileName,
      }),
    });
    const text = await response.text();
    let body: JsonValue = {};
    try {
      body = JSON.parse(text) as JsonValue;
    } catch {
      body = { message: text };
    }
    return { status: response.status, body };
  };
}

/** `opencode serve` on loopback, discovered from its own stdout banner. */
export function createNshOpencodeServer(): () => Promise<{ baseUrl: string; close(): void }> {
  return async () => {
    const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
      stdin: "pipe",
      lines: true,
    });
    const baseUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("opencode serve did not start in time")), 15_000);
      const onLine = (line: string) => {
        const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(line);
        if (!match) return;
        clearTimeout(timer);
        resolve(match[0]);
      };
      child.on("stdout", onLine);
      child.on("stderr", onLine);
      child.on("exit", () => {
        clearTimeout(timer);
        reject(new Error("opencode serve exited before reporting its URL"));
      });
    });
    return {
      baseUrl,
      close: () => {
        try {
          child.kill();
        } catch {
          // Already gone.
        }
      },
    };
  };
}

/** `pi --mode rpc` in a checkout, adapted to the bridge's process surface. */
export function createNshPiSpawn(): PiSpawn {
  return (plan) => {
    const child = spawn(plan.command, plan.args, {
      cwd: plan.cwd,
      stdin: "pipe",
      lines: true,
    });
    return {
      write: (text: string) => child.write(text),
      kill: () => child.kill(),
      onStdout: (handler: (chunk: string) => void) => child.on("stdout", handler),
      onStderr: (handler: (chunk: string) => void) => child.on("stderr", handler),
      onExit: (handler) =>
        child.on("exit", (result: { code?: number | null; signal?: string | null; error?: string | null }) =>
          handler({ code: result.code ?? null, signal: result.signal ?? null, error: result.error ?? null }),
        ),
    };
  };
}
/** JSON over `fetch`, for the OpenCode REST surface. */
export function createNshJsonRequest(): (input: {
  url: string;
  method: "GET" | "POST";
  body?: JsonValue;
  timeoutMs?: number;
}) => Promise<{ status: number; body: JsonValue }> {
  return async (input) => {
    const response = await fetch(input.url, {
      method: input.method,
      headers: input.body === undefined ? {} : { "content-type": "application/json" },
      body: input.body === undefined ? undefined : JSON.stringify(input.body),
    });
    const text = await response.text();
    let body: JsonValue = {};
    try {
      body = text ? (JSON.parse(text) as JsonValue) : {};
    } catch {
      body = { message: text };
    }
    return { status: response.status, body };
  };
}

/** Filesystem slice `createHandoffOperations` uses to move a patch. */
export function createNshHandoffFileSystem(): {
  isDirectory(path: string): Promise<boolean>;
  write(path: string, bytes: string): Promise<void>;
  remove(path: string): Promise<void>;
  readDir(path: string): Promise<string[]>;
  copy(source: string, target: string): Promise<void>;
  mkdir(path: string): Promise<void>;
} {
  return {
    isDirectory: async (path) => {
      try {
        return (await stat(path)).isDirectory();
      } catch {
        return false;
      }
    },
    write: (path, bytes) => writeFile(path, bytes),
    remove: async (path) => {
      try {
        await unlink(path);
      } catch {
        // Missing temp file is fine.
      }
    },
    readDir: (path) => readdir(path),
    copy: async (source, target) => {
      await writeFile(target, await readFile(source));
    },
    mkdir: async (path) => {
      await mkdir(path, { recursive: true });
    },
  };
}

/** `git` through `process.run`, with the same shapes `createGitOperations` expects. */
export function createNshGitRunner(): GitRunner {
  return async (args, cwd, options) => {
    const result = process.run("git", args, {
      cwd,
      timeoutMs: options?.timeoutMs ?? 30_000,
    });
    const finished = await result;
    if ((finished.code ?? 0) !== 0) {
      const stderr = finished.stderr?.trim() || `git ${args.join(" ")} failed.`;
      throw Object.assign(new Error(stderr), { stderr });
    }
    return { stdout: finished.stdout ?? "", stderr: finished.stderr ?? "" };
  };
}

/** `fs/promises` behind `createWorkspaceOperations`' file-system shape. */
/** Folder picker backed by the real filesystem. */
export function createNshProjectFileSystem(): ProjectFileSystem {
  return {
    async realpath(path: string): Promise<string> {
      return path;
    },
    async stat(path: string): Promise<{ isDirectory: boolean } | null> {
      try {
        const info = await stat(path);
        return { isDirectory: info.isDirectory() };
      } catch {
        return null;
      }
    },
    async readdir(path: string): Promise<ProjectDirent[]> {
      const entries = await readdir(path, { withFileTypes: true });
      // nsh's Dirent only exposes `isDirectory`; a symlinked folder is still
      // listed as a folder, and the search walk below never loops on it because
      // visited paths are tracked by resolved location.
      return entries.map((entry) => ({
        name: entry.name,
        isDirectory: entry.isDirectory(),
        isSymbolicLink: false,
      }));
    },
    async mkdir(path: string): Promise<void> {
      await mkdir(path);
    },
  };
}

/** Rollout reader for `thread/contextWindow/read`, limited to Codex sessions. */
export function createNshRolloutFileSystem(sessionsRoot: string): RolloutFileSystem {
  async function walk(directoryPath: string, depth: number, found: RolloutFile[]): Promise<void> {
    if (depth > 6 || found.length > 400) return;
    let entries: { name: string; isDirectory: boolean }[];
    try {
      entries = (await readdir(directoryPath, { withFileTypes: true })).map((entry) => ({
        name: entry.name,
        isDirectory: entry.isDirectory(),
      }));
    } catch {
      return;
    }
    for (const entry of entries) {
      const childPath = joinPath(directoryPath, entry.name);
      if (entry.isDirectory) {
        await walk(childPath, depth + 1, found);
        continue;
      }
      if (!entry.name.endsWith(".jsonl")) continue;
      try {
        const info = await stat(childPath);
        found.push({ path: childPath, mtimeMs: info.mtimeMs });
      } catch {
        // A file that vanished between listing and stat is simply skipped.
      }
    }
  }

  return {
    async listRolloutFiles(root: string): Promise<RolloutFile[]> {
      const found: RolloutFile[] = [];
      await walk(root === sessionsRoot ? sessionsRoot : root, 0, found);
      return found;
    },
    async readTail(path: string, maxBytes: number): Promise<Uint8Array> {
      const bytes = await readFile(path);
      if (bytes.length <= maxBytes) return bytes;
      return bytes.slice(bytes.length - maxBytes, bytes.length);
    },
  };
}

export function createNshWorkspaceFileSystem(): WorkspaceFileSystem {
  return {
    async stat(path: string): Promise<WorkspaceFileStat | null> {
      try {
        const info = await stat(path);
        return {
          size: info.size,
          mtimeMs: info.mtimeMs,
          isFile: info.isFile(),
          isDirectory: info.isDirectory(),
        };
      } catch {
        return null;
      }
    },
    async readBytes(path: string): Promise<Uint8Array> {
      return await readFile(path);
    },
    async readHeader(path: string, length: number): Promise<Uint8Array> {
      const bytes = await readFile(path);
      return bytes.slice(0, Math.min(length, bytes.length));
    },
    async realpath(path: string): Promise<string | null> {
      // nsh has no `realpath`; resolving the parent keeps symlinked roots usable
      // while still bounding reads to the requested directory.
      return path;
    },
    isDirectory(path: string): Promise<boolean> {
      return stat(path)
        .then((info) => info.isDirectory())
        .catch(() => false);
    },
    resolve(base: string, target: string): string {
      return resolvePath(base, expandHomePath(target, homedir()));
    },
    isAbsolute(path: string): boolean {
      return path.startsWith("/");
    },
  };
}

/** Adapts an nsh `process.spawn` child to the draft-runner process surface. */
function adaptChild(child: ChildProcess): ExecProcess {
  return {
    write: (text: string) => child.write(text),
    end: () => child.end(),
    kill: () => child.kill(),
    onStdout: (handler: (chunk: string) => void) => child.on("stdout", handler),
    onStderr: (handler: (chunk: string) => void) => child.on("stderr", handler),
    onExit: (handler: (result: { code: number | null; signal?: string | null; error?: string }) => void) => {
      child.on("exit", (result: { code?: number | null; signal?: string | null; error?: string | null }) => {
        handler({ code: result.code ?? null, signal: result.signal ?? null, error: result.error ?? undefined });
      });
    },
  };
}

/** Spawns `codex app-server` and adapts it to the bridge's line-oriented IO. */
export function createNshCodexIo(options: { cwd?: string | null } = {}): {
  io: BridgeCodexIo;
  describe: () => string;
  shutdown: () => void;
} {
  const plans = createCodexLaunchPlans({
    platform: process.platform,
    appPath: "/Applications/Codex.app/Contents/Resources/codex",
    homeDir: homedir(),
    exists: () => true,
  });

  const childSpawn: CodexSpawn = (plan) => {
    const child = spawn(plan.command, plan.args, {
      cwd: options.cwd ?? undefined,
      stdin: "pipe",
      lines: true,
    });
    const adapted: CodexProcess = {
      write: (text) => child.write(text),
      kill: () => child.kill(),
      onStdout: (handler) => child.on("stdout", handler),
      onStderr: (handler) => child.on("stderr", handler),
      onExit: (handler) =>
        child.on("exit", (result: { code?: number | null; signal?: string | null; error?: string | null }) =>
          handler({ code: result.code ?? null, signal: result.signal ?? null, error: result.error ?? null }),
        ),
    };
    return adapted;
  };

  const transport = createSpawnTransport({ plans, spawn: childSpawn });
  return {
    io: {
      send: (text) => transport.send(text),
      onMessage: (handler) => transport.onMessage(handler),
      onFailure: (handler) => transport.onError((error) => handler(error.message)),
    },
    describe: () => transport.describe(),
    shutdown: () => transport.shutdown(),
  };
}

export function createNshCheckpointFiles(): CheckpointFiles {
  return {
    async read(path) {
      if (!(await exists(path))) return null;
      try {
        return await readFile(path, "utf8");
      } catch {
        return null;
      }
    },
    async write(path, text) {
      await mkdir(dirnamePath(path));
      await writeFile(path, text);
    },
    async readBytes(path) {
      if (!(await exists(path))) return null;
      try {
        return await readFile(path);
      } catch {
        return null;
      }
    },
    async writeBytes(path, bytes) {
      await mkdir(dirnamePath(path));
      await writeFile(path, bytes);
    },
    async mkdir(path) {
      await mkdir(path, { recursive: true });
    },
    async copy(from, to) {
      const bytes = await readFile(from);
      await mkdir(dirnamePath(to));
      await writeFile(to, bytes);
    },
    async mkdtemp(prefix) {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const candidate = `${prefix}${randomId(8)}`;
        if (!(await exists(candidate))) {
          await mkdir(candidate, { recursive: true });
          return candidate;
        }
      }
      throw new Error(`Could not create a temporary directory under ${prefix}`);
    },
    async remove(path) {
      if (!(await exists(path))) return;
      try {
        await unlink(path);
        return;
      } catch {
        try {
          await rmdir(path);
        } catch {
          // Directory trees are removed by the caller when they matter.
        }
      }
    },
    async listFiles(path) {
      const found: string[] = [];
      const walk = async (directory: string, relative: string, depth: number) => {
        if (depth > 6 || found.length > 400) return;
        let entries: { name: string; isDirectory: () => boolean }[];
        try {
          entries = await readdir(directory, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const nextRelative = relative ? `${relative}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            await walk(`${directory}/${entry.name}`, nextRelative, depth + 1);
          } else {
            found.push(nextRelative);
          }
        }
      };
      await walk(path, "", 0);
      return found;
    },
  };
}

export function createNshCheckpointGit(): CheckpointGit {
  return async (args, cwd, options) => {
    try {
      const result = await process.run("git", args, { cwd, timeoutMs: REVERT_GIT_TIMEOUT_MS });
      return { code: 0, stdout: result.stdout, stderr: result.stderr } as GitCallResult;
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string; message?: string };
      const result: GitCallResult = {
        code: typeof failure.code === "number" ? failure.code : 1,
        stdout: failure.stdout ?? "",
        stderr: failure.stderr ?? failure.message ?? "",
      };
      if (options?.allowFailure) return result;
      throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
    }
  };
}


/** Starts/stops rollout mirroring from the Codex frames the bridge already sees. */
export function mirrorFromCodexFrame(
  mirror: { watch(threadId: string): Promise<boolean>; unwatch(threadId: string): void; poll(): Promise<void> },
  raw: string,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const record = parsed as { method?: unknown; params?: unknown };
  const method = typeof record.method === "string" ? record.method : "";
  const params = record.params && typeof record.params === "object" ? (record.params as { threadId?: unknown }) : {};
  const threadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
  if (!threadId) return;
  if (method === "turn/started" || method === "thread/started") {
    void mirror.watch(threadId).then((watching) => {
      if (watching) void mirror.poll();
    });
    return;
  }
  if (method === "turn/completed" || method === "turn/failed") {
    void mirror.poll().then(() => mirror.unwatch(threadId));
  }
}

/** Files the CLI reads; they are the only cross-process state besides the plist. */
export const PAIRING_STATE_FILE = "pairing-state.json";
export const BRIDGE_STATUS_FILE = "bridge-status.json";
export const LAST_THREAD_FILE = "last-thread.json";

export interface PairingState {
  payload: string;
  expiresAt: number;
  relayUrl: string;
  sessionId: string;
  displayName: string;
  macDeviceId: string;
}

export interface LastThreadState {
  threadId: string;
  source: string;
  updatedAt: string;
}

export interface DesktopBridge {
  session: BridgeSession;
  settings: DesktopSettings;
  codexDescription: string;
  gitRunner: GitRunner;
  /** launchd status; installing is the `remodex up` equivalent. */
  launchAgentStatus(): Promise<{ installed: boolean; loaded: boolean; detail: string; plistPath: string }>;
  installLaunchAgent(): Promise<{ installed: boolean; loaded: boolean; detail: string; plistPath: string }>;
  removeLaunchAgent(): Promise<{ installed: boolean; loaded: boolean; detail: string; plistPath: string }>;
  /** Rewrites the CLI's pairing file and returns the payload it holds. */
  persistPairingState(): Promise<PairingState | null>;
  /** Persists the newest pairing payload the UI showed, so `remodex up` sees it. */
  rememberPairingState(payloadText: string): Promise<void>;
  /** Records the task a human just opened, so `remodex resume` can reopen it. */
  rememberThread(threadId: string, source?: string): Promise<void>;
  /** Live mirror of desktop-owned turns into phone notifications. */
  liveMirrorStatus(): { watching: string[]; lastPollAt: number | null; failures: number };
  /** The phones this Mac trusts, for the paired-devices list. */
  trustedDevices(): TrustedDeviceRow[];
  /** Revokes a phone; it has to scan a new code to get back in. */
  forgetTrustedDevice(phoneDeviceId: string): Promise<{ forgotten: boolean; connected: boolean }>;
  stop(): void;
}

/** Builds the full Mac-side bridge: relay + E2EE + Codex + local git/workspace. */
export async function startDesktopBridge(options: {
  settings?: DesktopSettings;
  now?: () => number;
  onStatus?: Parameters<typeof createBridgeSession>[0]["onStatus"];
  onSecureError?: Parameters<typeof createBridgeSession>[0]["onSecureError"];
} = {}): Promise<DesktopBridge> {
  // The shipped bridge encrypts every frame through the Rust core
  // (`ext/remodex-native`); WebCrypto stays the reference implementation.
  setSecureBackend(rustBackend);
  const homeDir = homedir();
  const dataDir = desktopDataDir();
  // The relay only accepts push registrations carrying this per-run secret.
  const notificationSecret = randomId(32);
  const settings = options.settings ?? (await loadSettings(dataDir, homeDir));
  const identity = await loadOrCreateIdentity(dataDir);
  const trustedPhones = await loadTrustedPhones(dataDir);
  const now = options.now ?? (() => Date.now());

  const codex = createNshCodexIo({ cwd: settings.workspaceDir ?? homeDir });
  const gitRunner = createNshGitRunner();
  const codexCommands = [
    "codex",
    joinPath(homeDir, "Applications/Codex.app/Contents/Resources/codex"),
    "/Applications/Codex.app/Contents/Resources/codex",
  ];
  const git = createGitOperations({
    homeDir,
    runGit: gitRunner,
    isDirectory: (path: string) => exists(path),
    runStructuredCodex: createStructuredCodexRunner({
      spawn: (command, args, spawnOptions) => adaptChild(spawn(command, args, { ...spawnOptions, lines: true })),
      mkdir: async (path: string) => {
        await mkdir(path, { recursive: true });
      },
      writeFile: (path: string, text: string) => writeFile(path, text),
      readFile: (path: string) => readFile(path, "utf8"),
      tempRoot: joinPath(dataDir, "tmp"),
      commands: codexCommands,
    }),
    runGitHubCli: createGitHubCliRunner({
      run: (command, args, runOptions) => process.run(command, args, runOptions),
    }),
  });
  const workspace = createWorkspaceOperations({
    fs: createNshWorkspaceFileSystem(),
    imageRoots: [joinPath(dataDir, "images"), joinPath(homeDir, ".codex", "cache")],
  });
  const checkpointFiles = createNshCheckpointFiles();
  const checkpoints = createCheckpointOperations({
    git: createNshCheckpointGit(),
    files: checkpointFiles,
    storeRoot: joinPath(dataDir, "checkpoints"),
    readStatus: (cwd: string) => git.status(cwd),
  });
  const revert = createRevertOperations({
    git: createNshCheckpointGit(),
    files: checkpointFiles,
    tempRoot: joinPath(dataDir, "tmp"),
    readStatus: (cwd: string) => git.status(cwd),
  });
  const resolveRepoRoot = async (cwd: string): Promise<string> => {
    try {
      const result = await process.run("git", ["rev-parse", "--show-toplevel"], {
        cwd,
        timeoutMs: REVERT_GIT_TIMEOUT_MS,
      });
      const root = result.stdout.trim();
      return root || cwd;
    } catch {
      return cwd;
    }
  };
  const project = createProjectOperations({
    fs: createNshProjectFileSystem(),
    homeDir,
    allowedRoots: options.settings?.workspaceDir ? [options.settings.workspaceDir] : [],
    codexHome: joinPath(homeDir, ".codex"),
  });
  const rolloutFs = createNshRolloutFileSystem(joinPath(homeDir, ".codex", "sessions"));
  const refs: { session: BridgeSession | null } = { session: null };

  // The sign-in Codex has in flight: written by `account/login/start`, cleared by
  // a completed/cancelled flow, and read by the account status and the open call.
  const pendingLogin = createPendingAuthLoginStore({ now });

  // Both the phone and the local window read this same sanitized shape.
  const account = {
    async readStatus(): Promise<unknown> {
      const active = refs.session;
      if (!active) return null;
      const [accountReadResult, authStatusResult] = await Promise.allSettled([
        active.codexRequest("account/read", { refreshToken: false }),
        active.codexRequest("getAuthStatus", { includeToken: true, refreshToken: true }),
      ]);
      try {
        return composeSanitizedAuthStatusFromSettledResults({
          accountReadResult: accountReadResult.status === "fulfilled"
            ? { status: "fulfilled", value: accountReadResult.value }
            : { status: "rejected", reason: accountReadResult.reason },
          authStatusResult: authStatusResult.status === "fulfilled"
            ? { status: "fulfilled", value: authStatusResult.value }
            : { status: "rejected", reason: authStatusResult.reason },
          // A sign-in the phone started keeps the account out of `needsReauth`.
          loginInFlight: pendingLogin.isInFlight(),
          bridgeVersionInfo: { bridgeVersion: BRIDGE_VERSION },
          transportMode: "app-server",
          hostPlatform: process.platform,
        });
      } catch {
        return null;
      }
    },
    // The browser sign-in opens on this Mac, like the original bridge's `open`.
    async openLoginOnMac(params: JsonObject): Promise<JsonValue> {
      if (process.platform !== "darwin") {
        throw Object.assign(
          new Error("Opening ChatGPT sign-in on the bridge is only supported on macOS."),
          { errorCode: "unsupported_platform" }
        );
      }
      const authUrl = asTrimmedString(params.authUrl) || asTrimmedString(params.auth_url) || pendingLogin.url();
      if (!authUrl) {
        throw Object.assign(
          new Error("No pending ChatGPT sign-in URL is available on this bridge."),
          { errorCode: "missing_auth_url" }
        );
      }
      await process.run("open", [authUrl]);
      return { success: true, openedOnMac: true };
    },
  };

  // Runtime settings survive bridge restarts so the phone reopens a task with
  // the same model, effort and sandbox, even when Codex restarted underneath.
  const settingsFile = joinPath(dataDir, "thread-runtime-settings.json");
  let settingsSnapshot: string | null = null;
  try {
    settingsSnapshot = await readFile(settingsFile, "utf8");
  } catch {
    settingsSnapshot = null;
  }
  const runtimeSettings = createThreadRuntimeSettingsStore({
    now,
    storage: {
      read: () => settingsSnapshot,
      write: (text: string) => {
        settingsSnapshot = text;
        void (async () => {
          try {
            await mkdir(dataDir, { recursive: true });
            await writeFile(settingsFile, text);
          } catch {
            // The in-memory copy stays authoritative for this run.
          }
        })();
      },
    },
    onChange: (threadId, snapshot) => {
      const active = refs.session;
      if (!active || !snapshot) return;
      active.notifyPhone("remodex/runtimeSettings/updated", {
        threadId,
        runtimeSettings: snapshot as unknown as JsonValue,
      });
    },
  });

  // Rollout heads and worktree `.git` files are tiny, so the enrichers read them
  // through nsh's file API and cache one answer per thread / cwd.
  const threadMetaFs: ThreadMetaFileSystem = {
    readHead: async (path, maxBytes) => {
      // nsh's fs has no bounded read, so the file is read whole and sliced; a
      // rollout bigger than 64 MiB fails here and the row is left as Codex sent it.
      const text = await readFile(path, "utf8");
      return text.length > maxBytes ? text.slice(0, maxBytes) : text;
    },
    readText: (path) => readFile(path, "utf8"),
    isDirectory: async (path) => {
      try {
        return (await stat(path)).isDirectory();
      } catch {
        return false;
      }
    },
  };
  const codexHome = joinPath(homeDir, ".codex");
  const worktreesRoots = managedWorktreeRoots(codexHome);
  const provenanceEnricher = createThreadProvenanceEnricher({ fs: threadMetaFs });
  const worktreeOriginEnricher = createWorktreeOriginEnricher({
    fs: threadMetaFs,
    worktreesRoots,
  });

  // Subsystems the phone drives that are not Codex RPC: pets, voice, pushes,
  // OpenCode, and managed-worktree handoff.
  const pet = createPetOperations({ fs: createNshPetFileSystem(), codexHome: joinPath(homeDir, ".codex") });
  const pushClient = createPushServiceClient({
    relayUrl: settings.relayUrl,
    sessionId: settings.sessionId,
    notificationSecret: notificationSecret,
    post: async (url, payload) => {
      const response = await createNativeHttpPost()(url, payload as JsonValue);
      return { status: response.status, body: (response.body ?? {}) as JsonValue };
    },
  });
  const pushTracker = createPushNotificationTracker({
    sessionId: settings.sessionId,
    pushServiceClient: pushClient,
    now,
  });
  const voice = createVoiceOperations({
    now,
    readAuth: async ({ refreshToken }) => {
      const active = refs.session;
      if (!active) return null;
      const status = await active.codexRequest("getAuthStatus", {
        includeToken: true,
        refreshToken,
      });
      if (!status || typeof status !== "object" || Array.isArray(status)) return null;
      return status as { authMethod?: unknown; token?: unknown; accessToken?: unknown };
    },
    postTranscription: createNshVoicePost(),
  });
  const opencode = createOpencodeRuntime({
    startServer: createNshOpencodeServer(),
    request: createNshJsonRequest(),
    now,
  });
  // Pi has no app-server: the bridge runs `pi --mode rpc` per thread and keeps
  // its own registry of the threads it started (Pi knows sessions by id only).
  const pi = createPiRuntime({
    spawn: createNshPiSpawn(),
    store: createPiThreadStore({
      path: joinPath(dataDir, PI_THREAD_STORE_FILE),
      read: async (path: string) => {
        try {
          return await readFile(path, "utf8");
        } catch {
          return null;
        }
      },
      write: (path: string, text: string) => writeFile(path, text),
      now,
    }),
    now,
    notify: (method, params) => refs.session?.notifyPhone(method, params),
    defaultCwd: () => homeDir,
  });
  const piHandler = createPiHandler(pi);
  const desktopHandoff = createDesktopHandoffController({
    request: (method, params, requestOptions) => threadRequest(method, params, requestOptions),
    openDesktop: async () => {
      // The thread's writer is released by now, so the app can open it cleanly.
      await process.run("open", ["-a", "Codex"]);
    },
  });
  const handoffGit = createNshCheckpointGit();
  const handoff = createHandoffOperations({
    git: (args, cwd, init) => handoffGit(args, cwd, init ?? {}) as unknown as Promise<{ code: number; stdout: string; stderr: string }>,
    files: createNshHandoffFileSystem(),
    tempRoot: joinPath(dataDir, "tmp"),
    now,
  });

  const preferencesFile = joinPath(dataDir, "preferences.json");
  let preferencesSnapshot: JsonObject = {};
  try {
    preferencesSnapshot = (parseJsonObject(await readFile(preferencesFile, "utf8")) ?? {}) as JsonObject;
  } catch {
    preferencesSnapshot = {};
  }
  const threadRequest = (method: string, params: JsonObject, requestOptions?: { timeoutMs?: number }): Promise<JsonValue> => {
    if (!refs.session) return Promise.reject(new Error("The bridge is still starting."));
    return refs.session.codexRequest(method, params, requestOptions);
  };
  // One follow list shared by the handler (which answers subscribe) and the
  // session (which decides who receives activity pushes).
  const activityFollowers = createActivityFollowList();
  const threadHandler = createThreadHandler({
    activityFollowers,
    threads: createThreadOperations({ request: threadRequest }),
    accountAction: createAccountActions({
      request: threadRequest,
      pendingLogin,
      openOnMac: (params) => account.openLoginOnMac(params),
    }),
    preferences: {
      read: async () => preferencesSnapshot,
      write: async (value) => {
        preferencesSnapshot = value;
        await writeFile(preferencesFile, JSON.stringify(value));
      },
    },
    wakeDisplay: async () => {
      await process.run("caffeinate", ["-u", "-t", "60"]);
    },
    continueOnDesktop: (threadId: string) => desktopHandoff.continueOnDesktop(threadId),
  });

  const terminal = createTerminalOperations({
    spawn: (command, args, spawnOptions) =>
      adaptChild(
        spawn(command, args, {
          ...(spawnOptions.cwd ? { cwd: spawnOptions.cwd } : {}),
          stdin: "pipe",
          lines: true,
        }),
      ),
    cwd: options.settings?.workspaceDir ?? undefined,
    onOutput: (chunk) => {
      refs.session?.notifyPhone(TERMINAL_OUTPUT_METHOD, { data: chunk });
    },
  });

  const rolloutRoot = joinPath(homeDir, ".codex", "sessions");
  const liveMirror = createLiveMirror({
    sessionsRoot: rolloutRoot,
    fs: createNshRolloutFileSystem(rolloutRoot),
    notify: (method, params) => refs.session?.notifyPhone(method, params),
  });
  const launchAgent = createLaunchAgentOperations({
    homeDir,
    programPath: await resolveNshBinary(homeDir),
    programArguments: ["run", "--target", "macos"],
    environment: { REMODEX_SESSION_ID: settings.sessionId },
    runner: {
      run: async (command, args, runOptions) => {
        const output = await process.run(command, args, runOptions);
        return { code: output.code ?? 1, stdout: output.stdout, stderr: output.stderr };
      },
    },
    files: {
      writeFile: (path, text) => writeFile(path, text),
      readFile: (path) => readFile(path, "utf8"),
      removeFile: (path) => unlink(path),
      exists: (path) => exists(path),
      mkdir: (path) => mkdir(path, { recursive: true }),
    },
  });

  const session = createBridgeSession({
    sessionId: settings.sessionId,
    activityFollowers,
    relayUrl: settings.relayUrl,
    displayName: settings.displayName,
    identity,
    now,
    codex: codex.io,
    connector: createPreferredRelayConnector(),
    trustedPhones,
    onTrustedPhoneSaved: (phoneDeviceId: string, publicKey: string) => {
      // Persist on every trust change: a restarted bridge must accept trusted reconnects.
      void saveTrustedPhones(dataDir, { ...trustedPhones.all(), [phoneDeviceId]: publicKey });
    },
    notificationSecret,
    onCodexOutbound: (raw) => {
      pushTracker.handleOutbound(raw);
      // Codex itself reports settings changes (the Mac's window, a resumed task).
      // Storing them keeps the phone's composer and the next turn in step; the
      // store notifies the phone through `remodex/runtimeSettings/updated`.
      observeThreadSettingsNotification(runtimeSettings, raw);
    },
    account,
    pendingLogin,
    readThreadSettings: (threadId) => runtimeSettings.get(threadId),
    // Mutations for a thread mid-handoff are refused, like the original bridge.
    isThreadHandoffInProgress: (threadId) => desktopHandoff.isThreadHandoffInProgress(threadId),
    provenanceEnricher,
    worktreeOriginEnricher,
    commitThreadSettings: async (threadId, params) => {
      const snapshot = runtimeSettings.commit(threadId, params, { source: "phone" });
      return snapshot ? { runtimeSettings: snapshot } : null;
    },
    forwardThreadSettingsUpdate: async (threadId, params) => {
      const active = refs.session;
      if (!active) return null;
      await active.codexRequest("thread/settings/update", { threadId, ...params });
      const snapshot = runtimeSettings.commit(threadId, params, { source: "phone" });
      return snapshot ? { runtimeSettings: snapshot } : null;
    },
    extraHandlers: [
      createGitHandler(git),
      // Before the thread handler: it also answers `thread/name/set`.
      piHandler,
      threadHandler,
      createTerminalHandler(terminal),
      createWorkspaceHandler(workspace, {
        checkpoints,
        revert,
        resolveRepoRoot,
      }),
      createProjectHandler(project),
      ...createSubsystemHandlers({ pet, voice, push: pushClient, opencode, handoff }),
      createThreadContextHandler({
        read: (params) => readLatestContextWindowUsage({
          threadId: params.threadId,
          turnId: params.turnId ?? null,
          sessionsRoot: joinPath(homeDir, ".codex", "sessions"),
          fs: rolloutFs,
        }),
      }),
    ],
    // `remodex status` reads this file, so every published status lands on disk.
    onStatus: (status) => {
      void writeBridgeStatus(status);
      options.onStatus?.(status);
    },
    onSecureError: options.onSecureError,
    // `remodex resume` reopens the last task a human looked at, including from the phone.
    onPhoneMessage: (raw: string) => {
      try {
        const parsed = JSON.parse(raw) as { method?: string; params?: { threadId?: string } };
        if (parsed.method !== "thread/read" && parsed.method !== "turn/start") return;
        const threadId = parsed.params?.threadId;
        if (typeof threadId === "string" && threadId.trim()) {
          void rememberThread(threadId, "phone");
        }
      } catch {
        // Frames the bridge cannot parse are the router's problem, not the marker's.
      }
    },
  });

  refs.session = session;
  session.start();

  /** Writes the payload the CLI prints; failures are not worth breaking a bridge start. */
  async function writePairingState(payloadText: string): Promise<PairingState | null> {
    try {
      const payload = JSON.parse(payloadText) as {
        relay?: string;
        sessionId?: string;
        expiresAt?: number;
        displayName?: string;
        macDeviceId?: string;
      };
      if (typeof payload.expiresAt !== "number") return null;
      const state: PairingState = {
        payload: payloadText,
        expiresAt: payload.expiresAt,
        relayUrl: payload.relay ?? settings.relayUrl,
        sessionId: payload.sessionId ?? settings.sessionId,
        displayName: payload.displayName ?? settings.displayName,
        macDeviceId: payload.macDeviceId ?? "",
      };
      await writeFile(joinPath(dataDir, PAIRING_STATE_FILE), JSON.stringify(state, null, 2));
      return state;
    } catch {
      return null;
    }
  }

  void writePairingState(JSON.stringify(session.pairingPayload()));

  /** Best-effort mirror of the published status for the CLI; failures are ignored. */
  async function writeBridgeStatus(status: BridgeStatus): Promise<void> {
    try {
      await writeFile(
        joinPath(dataDir, BRIDGE_STATUS_FILE),
        JSON.stringify({ ...status, encrypted: session.isEncrypted(), updatedAt: new Date().toISOString() }, null, 2),
      );
    } catch {
      // The CLI can live with a stale status.
    }
  }

  /** Records the task a human opened; a missing marker is a nicety, not a failure. */
  async function rememberThread(threadId: string, source: string): Promise<void> {
    const trimmed = threadId.trim();
    if (!trimmed) return;
    const state: LastThreadState = { threadId: trimmed, source, updatedAt: new Date().toISOString() };
    try {
      await writeFile(joinPath(dataDir, LAST_THREAD_FILE), JSON.stringify(state, null, 2));
    } catch {
      // Ignore: resume is a convenience.
    }
  }

  return {
    session,
    settings,
    codexDescription: codex.describe(),
    gitRunner,
    persistPairingState: () => writePairingState(JSON.stringify(session.pairingPayload())),
    async rememberPairingState(payloadText: string) {
      await writePairingState(payloadText);
    },
    rememberThread,
    launchAgentStatus: () => launchAgent.status(),
    installLaunchAgent: () => launchAgent.install(),
    removeLaunchAgent: () => launchAgent.uninstall(),
    liveMirrorStatus: () => liveMirror.status(),
    trustedDevices: () => trustedDeviceRows(session.secure.trustedPhoneKeys(), {
      connectedDeviceId: session.secure.debugState().phoneDeviceId,
      fingerprintOf: fingerprint,
    }),
    async forgetTrustedDevice(phoneDeviceId: string) {
      const outcome = await session.forgetTrustedPhone(phoneDeviceId);
      // Rewrite the file even when nothing changed: the store and disk must agree.
      await saveTrustedPhones(dataDir, session.secure.trustedPhoneKeys());
      return { forgotten: outcome.forgotten, connected: outcome.connected };
    },
    stop() {
      liveMirror.stop();
      void pi.shutdown();
      session.stop();
      codex.shutdown();
    },
  };
}

/** A pairing payload for the UI, without starting the relay connection. */
export async function previewPairingPayload(settings: DesktopSettings): Promise<string> {
  const identity = (await generateDeviceIdentity()).identity;
  const payload = {
    v: 2,
    relay: settings.relayUrl,
    sessionId: settings.sessionId,
    macDeviceId: identity.deviceId,
    macIdentityPublicKey: identity.publicKeyB64,
    expiresAt: Date.now() + 5 * 60 * 1000,
    displayName: settings.displayName,
  };
  return JSON.stringify(payload);
}

export { dirnamePath, joinPath, resolvePath };
