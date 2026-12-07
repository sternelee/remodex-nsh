// Thread row metadata the app-server drops: fork provenance from the rollout's
// `session_meta`, and the checkout a Codex-managed worktree was cut from.
//
// Both are one small read per thread ever seen, thanks to bounded LRU caches,
// so the phone's sidebar can group worktrees under their source project and
// tell a forked automation thread from the thread it copied its title from.

import { dirnamePath, joinPath } from "../core/paths";

/** How much of a rollout is read to find `session_meta`, which is written first. */
export const DEFAULT_METADATA_HEAD_BYTES = 256 * 1024;
export const PROVENANCE_MAX_ENTRIES = 4096;
export const WORKTREE_ORIGIN_MAX_ENTRIES = 1024;

export interface ThreadMetaFileSystem {
  /** Reads at most `maxBytes` from the start of a file. */
  readHead(path: string, maxBytes: number): Promise<string>;
  /** Reads a whole (small) file as text. */
  readText(path: string): Promise<string>;
  isDirectory(path: string): Promise<boolean>;
}

interface AnyRecord {
  [key: string]: unknown;
}

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export interface SessionProvenance {
  threadId: string;
  forkedFromId: string;
  threadSource: string;
}

const EMPTY_PROVENANCE: SessionProvenance = { threadId: "", forkedFromId: "", threadSource: "" };

/**
 * Reads `forked_from_id` / `thread_source` out of the first `session_meta` line.
 * An unreadable or still-being-written head yields empty strings, so the row is
 * left exactly as app-server sent it.
 */
export function parseSessionMetaProvenance(head: string): SessionProvenance {
  let lineStart = 0;
  while (lineStart < head.length) {
    let lineEnd = head.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = head.length;
    const line = head.slice(lineStart, lineEnd).trim();
    lineStart = lineEnd + 1;
    if (!line) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      // A half-written or oversized line is not trusted; keep looking.
      continue;
    }
    if (!isRecord(entry) || entry.type !== "session_meta") continue;
    const payload = isRecord(entry.payload) ? entry.payload : {};
    return {
      threadId: trimmed(payload.id) || trimmed(payload.thread_id) || trimmed(payload.threadId),
      forkedFromId: trimmed(payload.forked_from_id) || trimmed(payload.forkedFromId),
      threadSource: trimmed(payload.thread_source) || trimmed(payload.threadSource),
    };
  }
  return { ...EMPTY_PROVENANCE };
}

const THREAD_ROW_KEYS = ["data", "items", "threads"];

/** True for the responses whose rows the bridge annotates before relaying. */
export function isThreadRowMethod(method: string): boolean {
  return method === "thread/list" || method === "thread/read" || method === "thread/resume";
}

/**
 * Visits every thread row once, so several enrichers share one traversal.
 * Error envelopes and unrelated methods pass through untouched.
 */
export async function forEachThreadRow(
  method: string,
  envelope: AnyRecord,
  visit: (thread: AnyRecord) => Promise<void> | void,
): Promise<void> {
  if (!isThreadRowMethod(method) || envelope.error) return;
  const result = isRecord(envelope.result) ? envelope.result : null;
  if (!result) return;
  if (method !== "thread/list") {
    const thread = isRecord(result.thread) ? result.thread : null;
    if (thread) await visit(thread);
    return;
  }
  const key = THREAD_ROW_KEYS.find((candidate) => Array.isArray(result[candidate]));
  if (!key) return;
  for (const row of result[key] as unknown[]) {
    if (isRecord(row)) await visit(row);
  }
}

function threadRowId(thread: AnyRecord): string {
  return trimmed(thread.id) || trimmed(thread.threadId);
}

function threadRowCwd(thread: AnyRecord): string {
  for (const key of ["cwd", "workingDirectory", "working_directory", "current_working_directory"]) {
    const candidate = trimmed(thread[key]);
    if (candidate) return candidate;
  }
  return "";
}

export interface ThreadProvenanceEnricher {
  enrich(method: string, envelope: AnyRecord): Promise<AnyRecord>;
  cacheSize(): number;
}

/**
 * Fills `forkedFromId` / `threadSource` from the rollout head when app-server
 * returned null for them. A failed read is retried on the next list instead of
 * being cached, because a freshly forked thread's rollout may still be empty.
 */
export function createThreadProvenanceEnricher(options: {
  fs: ThreadMetaFileSystem;
  maxEntries?: number;
  headBytes?: number;
}): ThreadProvenanceEnricher {
  const maxEntries = options.maxEntries ?? PROVENANCE_MAX_ENTRIES;
  const headBytes = options.headBytes ?? DEFAULT_METADATA_HEAD_BYTES;
  const cache = new Map<string, SessionProvenance>();

  async function readProvenance(threadId: string, filePath: string): Promise<SessionProvenance> {
    const cached = cache.get(threadId);
    if (cached) {
      // Refresh insertion order so the Map behaves as an LRU.
      cache.delete(threadId);
      cache.set(threadId, cached);
      return cached;
    }
    let provenance: SessionProvenance = { ...EMPTY_PROVENANCE };
    try {
      provenance = parseSessionMetaProvenance(await options.fs.readHead(filePath, headBytes));
    } catch {
      // A rotated, half-written, or unreadable rollout leaves the row as-is.
      return provenance;
    }
    if (!provenance.threadId) return provenance;
    cache.set(threadId, provenance);
    while (cache.size > Math.max(1, maxEntries)) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return provenance;
  }

  async function attach(thread: AnyRecord): Promise<void> {
    const threadId = threadRowId(thread);
    const filePath = trimmed(thread.path) || trimmed(thread.rolloutPath);
    if (!threadId || !filePath) return;
    // Never overwrite what app-server did resolve; this only fills the gaps.
    if (trimmed(thread.forkedFromId) && trimmed(thread.threadSource)) return;
    const provenance = await readProvenance(threadId, filePath);
    if (!trimmed(thread.forkedFromId) && provenance.forkedFromId) {
      thread.forkedFromId = provenance.forkedFromId;
    }
    if (!trimmed(thread.threadSource) && provenance.threadSource) {
      thread.threadSource = provenance.threadSource;
    }
  }

  return {
    async enrich(method, envelope) {
      await forEachThreadRow(method, envelope, attach);
      return envelope;
    },
    cacheSize: () => cache.size,
  };
}

export interface WorktreeScope {
  worktreeRoot: string;
  relativePath: string;
}

/**
 * Managed worktrees live at `<codexHome>/worktrees/<token>/<repo>`, so a row's
 * cwd nested deeper still belongs to that worktree.
 */
export function resolveManagedWorktreeScope(cwd: string, roots: string[]): WorktreeScope | null {
  for (const root of roots) {
    if (!root) continue;
    const prefix = root.endsWith("/") ? root : `${root}/`;
    if (!cwd.startsWith(prefix)) continue;
    const segments = cwd.slice(prefix.length).split("/").filter(Boolean);
    if (segments.length < 2) continue;
    return {
      worktreeRoot: joinPath(root, segments[0], segments[1]),
      relativePath: segments.slice(2).join("/"),
    };
  }
  return null;
}

/**
 * A linked worktree's `.git` file names its owner as
 * `gitdir: <checkout>/.git/worktrees/<name>`; anything else is not a worktree.
 */
export function owningCheckoutRoot(worktreeRoot: string, gitFileText: string): string {
  const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(gitFileText);
  if (!match) return "";
  const target = match[1];
  const gitDir = target.startsWith("/") ? target : joinPath(worktreeRoot, target);
  const segments = gitDir.split("/").filter(Boolean);
  // Only <checkout>/.git/worktrees/<name> identifies a linked worktree.
  if (segments.length < 4) return "";
  if (segments[segments.length - 2] !== "worktrees") return "";
  if (segments[segments.length - 3] !== ".git") return "";
  return dirnamePath(dirnamePath(dirnamePath(gitDir)));
}

export interface WorktreeOriginEnricher {
  enrich(method: string, envelope: AnyRecord): Promise<AnyRecord>;
  originPathFor(cwd: string): Promise<string>;
  cacheSize(): number;
}

/**
 * Sets `worktreeOriginPath` on rows whose cwd is a managed worktree, so the
 * phone groups them under the checkout instead of a look-alike project row.
 */
export function createWorktreeOriginEnricher(options: {
  fs: ThreadMetaFileSystem;
  worktreesRoots: string[];
  maxEntries?: number;
}): WorktreeOriginEnricher {
  const maxEntries = options.maxEntries ?? WORKTREE_ORIGIN_MAX_ENTRIES;
  const cache = new Map<string, string>();

  async function resolveOriginPath(cwd: string): Promise<string> {
    const cached = cache.get(cwd);
    if (cached !== undefined) {
      // Refresh insertion order so the Map behaves as an LRU.
      cache.delete(cwd);
      cache.set(cwd, cached);
      return cached;
    }
    const scope = resolveManagedWorktreeScope(cwd, options.worktreesRoots);
    if (!scope) return "";
    let originPath = "";
    try {
      const gitFile = await options.fs.readText(joinPath(scope.worktreeRoot, ".git"));
      const checkoutRoot = owningCheckoutRoot(scope.worktreeRoot, gitFile);
      if (checkoutRoot) {
        if (!scope.relativePath) {
          originPath = checkoutRoot;
        } else {
          // Package-scoped chats point at a subdirectory; mirror it when it exists.
          const scopedPath = joinPath(checkoutRoot, scope.relativePath);
          originPath = (await options.fs.isDirectory(scopedPath)) ? scopedPath : checkoutRoot;
        }
      }
    } catch {
      // A removed worktree resolves to "", and its path is never reused.
    }
    // Removed worktrees stay cached empty: their path is never reused, so there
    // is no point re-reading the disk on every list refresh.
    cache.set(cwd, originPath);
    while (cache.size > Math.max(1, maxEntries)) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return originPath;
  }

  async function attach(thread: AnyRecord): Promise<void> {
    if (trimmed(thread.worktreeOriginPath)) return;
    const cwd = threadRowCwd(thread);
    if (!cwd) return;
    const originPath = await resolveOriginPath(cwd);
    if (originPath) thread.worktreeOriginPath = originPath;
  }

  return {
    async enrich(method, envelope) {
      await forEachThreadRow(method, envelope, attach);
      return envelope;
    },
    originPathFor: resolveOriginPath,
    cacheSize: () => cache.size,
  };
}

/**
 * The worktrees root inside a Codex home. `extraRoots` accepts the resolved
 * spelling of the same path, since `CODEX_HOME` can sit behind a symlink while
 * thread rows carry the resolved one.
 */
export function managedWorktreeRoots(codexHome: string, ...extraRoots: string[]): string[] {
  const root = joinPath(codexHome, "worktrees");
  const roots = [root];
  for (const extra of extraRoots) {
    if (extra && extra !== root) roots.push(extra);
  }
  return roots;
}
