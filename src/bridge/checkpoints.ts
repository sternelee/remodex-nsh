// Hidden Git checkpoints: turn-scoped snapshots the phone can diff and restore.
//
// A checkpoint is a commit object reachable from `refs/remodex/checkpoints/...`.
// Capturing never touches the index or the worktree: `git stash create` builds
// the tree in a private index, and untracked files are copied into the
// checkpoint store because a stash commit does not carry them.

import { basenamePath, joinPath } from "../core/paths";
import { toBase64, utf8 } from "../core/encoding";
import { firstString, type JsonValue } from "../core/json";

export const CHECKPOINT_REFS_PREFIX = "refs/remodex/checkpoints";
export const CHECKPOINT_GIT_TIMEOUT_MS = 30_000;
export const UNSUPPORTED_CHECKPOINT_REF_MESSAGE =
  "Workspace checkpoint refs must stay inside the Remodex checkpoint namespace.";

export type CheckpointKind = "turnStart" | "turnEnd" | "messageStart" | "custom" | "restoreBackup";

export interface CheckpointDescriptor {
  ref: string;
  kind: string;
  threadId: string;
  turnId: string | null;
  messageId: string | null;
}

export interface GitCallResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type CheckpointGit = (
  args: string[],
  cwd: string,
  options?: { allowFailure?: boolean },
) => Promise<GitCallResult>;

export interface CheckpointFiles {
  /** Reads a UTF-8 file, or null when it does not exist. */
  read(path: string): Promise<string | null>;
  write(path: string, text: string): Promise<void>;
  readBytes(path: string): Promise<Uint8Array | null>;
  writeBytes(path: string, bytes: Uint8Array): Promise<void>;
  mkdir(path: string): Promise<void>;
  /** Copies a file, creating the destination directory. */
  copy(from: string, to: string): Promise<void>;
  /** Creates a unique directory under `prefix`. */
  mkdtemp(prefix: string): Promise<string>;
  /** Deletes a file or a directory tree; missing paths are ignored. */
  remove(path: string): Promise<void>;
  /** Lists files under `path` recursively, as paths relative to `path`. */
  listFiles(path: string): Promise<string[]>;
}

export interface CheckpointError extends Error {
  errorCode: string;
  userMessage: string;
}

export function checkpointError(errorCode: string, userMessage: string): CheckpointError {
  const error = new Error(userMessage) as CheckpointError;
  error.errorCode = errorCode;
  error.userMessage = userMessage;
  return error;
}

export function isCheckpointError(value: unknown): value is CheckpointError {
  return (
    value instanceof Error &&
    typeof (value as { errorCode?: unknown }).errorCode === "string" &&
    typeof (value as { userMessage?: unknown }).userMessage === "string"
  );
}

function encodeRefSegment(value: string): string {
  return toBase64(utf8(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function checkpointRefFor(input: {
  threadId: string;
  kind: string;
  turnId?: string | null;
  messageId?: string | null;
  stamp?: string;
}): string {
  const threadKey = encodeRefSegment(requireIdentifier(input.threadId, "threadId"));
  switch (input.kind) {
    case "messageStart":
      return `${CHECKPOINT_REFS_PREFIX}/${threadKey}/message-start/${encodeRefSegment(
        requireIdentifier(input.messageId ?? "", "messageId"),
      )}`;
    case "turnStart":
      return `${CHECKPOINT_REFS_PREFIX}/${threadKey}/turn-start/${encodeRefSegment(
        requireIdentifier(input.turnId ?? "", "turnId"),
      )}`;
    case "turnEnd":
    case "turn":
      return `${CHECKPOINT_REFS_PREFIX}/${threadKey}/turn/${encodeRefSegment(
        requireIdentifier(input.turnId ?? "", "turnId"),
      )}`;
    case "restoreBackup":
      return `${CHECKPOINT_REFS_PREFIX}/${threadKey}/restore-backup/${
        input.stamp ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`
      }`;
    default:
      throw checkpointError("invalid_checkpoint_kind", `Unsupported workspace checkpoint kind: ${input.kind}`);
  }
}

export function validateCheckpointRef(checkpointRef: unknown): string {
  const normalized = typeof checkpointRef === "string" ? checkpointRef.trim() : "";
  if (!normalized.startsWith(`${CHECKPOINT_REFS_PREFIX}/`)) {
    throw checkpointError("invalid_checkpoint_ref", UNSUPPORTED_CHECKPOINT_REF_MESSAGE);
  }
  if (normalized.includes("..") || normalized.includes(" ")) {
    throw checkpointError("invalid_checkpoint_ref", "Workspace checkpoint ref contains invalid path segments.");
  }
  return normalized;
}

export function requireIdentifier(value: unknown, name: string): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) {
    throw checkpointError("missing_checkpoint_identifier", `Workspace checkpoint requires ${name}.`);
  }
  return normalized;
}

function pickString(...candidates: (string | null)[]): string | null {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return null;
}

function readString(source: Record<string, JsonValue>, key: string): string | null {
  const value = source[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function resolveCheckpointDescriptor(
  params: Record<string, JsonValue>,
  prefix = "",
): CheckpointDescriptor {
  const directRef = pickString(readString(params, `${prefix}CheckpointRef`), prefix ? null : readString(params, "checkpointRef"));
  if (directRef) {
    return {
      ref: validateCheckpointRef(directRef),
      kind: pickString(readString(params, `${prefix}CheckpointKind`), readString(params, "checkpointKind")) ?? "custom",
      threadId: readString(params, "threadId") ?? "",
      turnId: readString(params, "turnId"),
      messageId: readString(params, "messageId"),
    };
  }

  const threadId = requireIdentifier(readString(params, "threadId") ?? "", "threadId");
  const kind =
    pickString(
      readString(params, `${prefix}CheckpointKind`),
      readString(params, `${prefix}Kind`),
      readString(params, "checkpointKind"),
      readString(params, "kind"),
    ) ?? "turnEnd";
  const turnId = pickString(readString(params, `${prefix}TurnId`), readString(params, "turnId"));
  const messageId = pickString(readString(params, `${prefix}MessageId`), readString(params, "messageId"));
  return {
    ref: checkpointRefFor({ threadId, kind, turnId, messageId }),
    kind,
    threadId,
    turnId: turnId ?? null,
    messageId: messageId ?? null,
  };
}

export function resolveCheckpointRef(params: Record<string, JsonValue>, prefix: string): string {
  const directRef = pickString(
    readString(params, `${prefix}CheckpointRef`),
    readString(params, `${prefix}Ref`),
    prefix === "target" ? readString(params, "checkpointRef") : null,
  );
  if (directRef) return validateCheckpointRef(directRef);
  return resolveCheckpointDescriptor(params, prefix).ref;
}

function splitLines(output: string): string[] {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export interface CheckpointMetadata {
  ref: string;
  commit: string;
  untrackedFiles: string[];
  capturedAt: number;
}

export interface CheckpointOperationsOptions {
  git: CheckpointGit;
  files: CheckpointFiles;
  /** Directory that holds untracked snapshots and metadata. */
  storeRoot: string;
  now?: () => number;
  readStatus?: (cwd: string) => Promise<unknown>;
}

export interface CheckpointOperations {
  capture(repoRoot: string, params: Record<string, JsonValue>): Promise<Record<string, JsonValue>>;
  copy(repoRoot: string, params: Record<string, JsonValue>): Promise<Record<string, JsonValue>>;
  diff(repoRoot: string, params: Record<string, JsonValue>): Promise<Record<string, JsonValue>>;
  restorePreview(repoRoot: string, params: Record<string, JsonValue>): Promise<Record<string, JsonValue>>;
  restoreApply(repoRoot: string, params: Record<string, JsonValue>): Promise<Record<string, JsonValue>>;
}

export function createCheckpointOperations(options: CheckpointOperationsOptions): CheckpointOperations {
  const now = options.now ?? (() => Date.now());
  const git = options.git;

  async function run(args: string[], cwd: string): Promise<string> {
    const result = await git(args, cwd);
    return result.stdout;
  }

  async function attempt(args: string[], cwd: string): Promise<GitCallResult> {
    return git(args, cwd, { allowFailure: true });
  }

  function metaPath(ref: string): string {
    return joinPath(options.storeRoot, `${encodeRefSegment(ref)}.json`);
  }

  function snapshotRoot(ref: string): string {
    return joinPath(options.storeRoot, `snapshots/${encodeRefSegment(ref)}`);
  }

  async function hasHeadCommit(repoRoot: string): Promise<boolean> {
    const result = await attempt(["rev-parse", "--verify", "--quiet", "HEAD"], repoRoot);
    return result.code === 0 && result.stdout.trim().length > 0;
  }

  async function readMetadata(ref: string): Promise<CheckpointMetadata | null> {
    const raw = await options.files.read(metaPath(ref));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<CheckpointMetadata>;
      if (typeof parsed.commit !== "string") return null;
      return {
        ref,
        commit: parsed.commit,
        untrackedFiles: Array.isArray(parsed.untrackedFiles) ? parsed.untrackedFiles.filter((p) => typeof p === "string") : [],
        capturedAt: typeof parsed.capturedAt === "number" ? parsed.capturedAt : 0,
      };
    } catch {
      return null;
    }
  }

  async function writeMetadata(metadata: CheckpointMetadata): Promise<void> {
    await options.files.mkdir(options.storeRoot);
    await options.files.write(metaPath(metadata.ref), `${JSON.stringify(metadata)}\n`);
  }

  async function captureCommit(repoRoot: string): Promise<string> {
    if (await hasHeadCommit(repoRoot)) {
      // stash create builds a commit from index + worktree in a private index and
      // leaves both untouched; an empty result means the tree equals HEAD.
      const created = (await run(["stash", "create"], repoRoot)).trim();
      if (created) return created;
      return (await run(["rev-parse", "HEAD"], repoRoot)).trim();
    }

    await run(["add", "-A", "--", "."], repoRoot);
    const treeOid = (await run(["write-tree"], repoRoot)).trim();
    if (!treeOid) {
      throw checkpointError("checkpoint_capture_failed", "Git did not produce a checkpoint tree.");
    }
    const commitOid = (
      await run(["commit-tree", treeOid, "-m", "remodex checkpoint"], repoRoot)
    ).trim();
    if (!commitOid) {
      throw checkpointError("checkpoint_capture_failed", "Git did not produce a checkpoint commit.");
    }
    await run(["reset", "--quiet", "--", "."], repoRoot);
    return commitOid;
  }

  async function captureRepo(repoRoot: string, ref: string): Promise<string> {
    const commit = await captureCommit(repoRoot);
    await run(["update-ref", ref, commit], repoRoot);

    const untrackedFiles = splitLines(
      await run(["ls-files", "--others", "--exclude-standard"], repoRoot),
    );
    const root = snapshotRoot(ref);
    for (const relativePath of untrackedFiles) {
      await options.files.copy(joinPath(repoRoot, relativePath), joinPath(root, relativePath));
    }
    await writeMetadata({ ref, commit, untrackedFiles, capturedAt: now() });
    return commit;
  }

  async function resolveCommit(repoRoot: string, ref: string): Promise<string | null> {
    const result = await attempt(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repoRoot);
    if (result.code !== 0) return null;
    const commit = result.stdout.trim();
    return commit || null;
  }

  async function changedFiles(repoRoot: string, commit: string): Promise<string[]> {
    return splitLines(await run(["diff", "--name-only", commit, "--"], repoRoot));
  }

  async function stagedFiles(repoRoot: string, paths: string[]): Promise<string[]> {
    const args = ["diff", "--name-only", "--cached"];
    if (paths.length) args.push("--", ...paths);
    return splitLines(await run(args, repoRoot));
  }

  async function untrackedFiles(repoRoot: string): Promise<string[]> {
    return splitLines(await run(["ls-files", "--others", "--exclude-standard"], repoRoot));
  }

  async function status(repoRoot: string): Promise<unknown> {
    if (!options.readStatus) return null;
    try {
      return await options.readStatus(repoRoot);
    } catch {
      return null;
    }
  }

  async function restorePreview(repoRoot: string, params: Record<string, JsonValue>) {
    const ref = resolveCheckpointRef(params, "target");
    const commit = await resolveCommit(repoRoot, ref);
    if (!commit) {
      throw checkpointError(
        "checkpoint_not_found",
        `No workspace checkpoint exists at ${ref}.`,
      );
    }
    const changed = await changedFiles(repoRoot, commit);
    const staged = await stagedFiles(repoRoot, []);
    const untracked = await untrackedFiles(repoRoot);
    const metadata = await readMetadata(ref);
    const affected = uniqueSorted([...changed, ...staged, ...untracked, ...(metadata?.untrackedFiles ?? [])]);
    return {
      canRestore: true,
      repoRoot,
      checkpointRef: ref,
      commit,
      affectedFiles: affected,
      stagedFiles: staged,
      untrackedFiles: uniqueSorted([...untracked, ...(metadata?.untrackedFiles ?? [])]),
    };
  }

  return {
    async capture(repoRoot, params) {
      const descriptor = resolveCheckpointDescriptor(params, "");
      const commit = await captureRepo(repoRoot, descriptor.ref);
      return {
        repoRoot,
        checkpointRef: descriptor.ref,
        checkpointKind: descriptor.kind,
        commit,
        threadId: descriptor.threadId,
        ...(descriptor.turnId ? { turnId: descriptor.turnId } : {}),
        ...(descriptor.messageId ? { messageId: descriptor.messageId } : {}),
      };
    },

    async copy(repoRoot, params) {
      const sourceRef = resolveCheckpointRef(params, "source");
      const target = resolveCheckpointDescriptor(params, "target");
      const sourceCommit = await resolveCommit(repoRoot, sourceRef);
      if (!sourceCommit) {
        return { copied: false, repoRoot, sourceCheckpointRef: sourceRef, checkpointRef: target.ref };
      }
      await run(["update-ref", target.ref, sourceCommit], repoRoot);
      const metadata = await readMetadata(sourceRef);
      await writeMetadata({
        ref: target.ref,
        commit: sourceCommit,
        untrackedFiles: metadata?.untrackedFiles ?? [],
        capturedAt: now(),
      });
      const sourceRoot = snapshotRoot(sourceRef);
      const targetRoot = snapshotRoot(target.ref);
      for (const relativePath of metadata?.untrackedFiles ?? []) {
        await options.files.copy(joinPath(sourceRoot, relativePath), joinPath(targetRoot, relativePath));
      }
      return {
        copied: true,
        repoRoot,
        sourceCheckpointRef: sourceRef,
        checkpointRef: target.ref,
        checkpointKind: target.kind,
        commit: sourceCommit,
        threadId: target.threadId,
        ...(target.turnId ? { turnId: target.turnId } : {}),
        ...(target.messageId ? { messageId: target.messageId } : {}),
      };
    },

    async diff(repoRoot, params) {
      const fromRef = resolveCheckpointRef(params, "from");
      const toRef = resolveCheckpointRef(params, "to");
      const fromCommit = await resolveCommit(repoRoot, fromRef);
      if (!fromCommit) {
        throw checkpointError("checkpoint_not_found", `No workspace checkpoint exists at ${fromRef}.`);
      }
      const toCommit = await resolveCommit(repoRoot, toRef);
      if (!toCommit) {
        throw checkpointError("checkpoint_not_found", `No workspace checkpoint exists at ${toRef}.`);
      }
      const diff = await run(["diff", "--patch", "--minimal", "--no-color", fromCommit, toCommit], repoRoot);
      return { repoRoot, fromCheckpointRef: fromRef, toCheckpointRef: toRef, diff };
    },

    restorePreview,

    async restoreApply(repoRoot, params) {
      if (params.confirmDestructiveRestore !== true) {
        throw checkpointError(
          "restore_confirmation_required",
          "Checkpoint restore requires explicit destructive-restore confirmation.",
        );
      }
      const preview = await restorePreview(repoRoot, params);
      const expectedTargetCommit = readString(params, "expectedTargetCommit");
      if (expectedTargetCommit && preview.commit !== expectedTargetCommit) {
        throw checkpointError(
          "checkpoint_changed",
          "The workspace checkpoint changed after preview. Review the restore again before applying it.",
        );
      }

      const threadId = requireIdentifier(readString(params, "threadId") ?? "", "threadId");
      const backupRef = checkpointRefFor({ threadId, kind: "restoreBackup", stamp: `${now()}-${randomSuffix()}` });
      const backupCommit = await captureRepo(repoRoot, backupRef);

      await run(["restore", "--source", preview.commit, "--worktree", "--staged", "--", "."], repoRoot);
      await run(["clean", "-fd", "--", "."], repoRoot);
      if (await hasHeadCommit(repoRoot)) {
        await run(["reset", "--quiet", "--", "."], repoRoot);
      }
      const metadata = await readMetadata(preview.checkpointRef);
      const root = snapshotRoot(preview.checkpointRef);
      for (const relativePath of metadata?.untrackedFiles ?? []) {
        await options.files.copy(joinPath(root, relativePath), joinPath(repoRoot, relativePath));
      }

      return {
        success: true,
        repoRoot,
        checkpointRef: preview.checkpointRef,
        backupCheckpointRef: backupRef,
        backupCommit,
        restoredFiles: preview.affectedFiles,
        status: (await status(repoRoot)) as JsonValue,
      };
    },
  };
}

function randomSuffix(): string {
  return Math.random().toString(16).slice(2);
}

export function uniqueSorted(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))].sort();
}

/** Human-readable label for logs and the UI. */
export function describeCheckpointRef(ref: string): string {
  const parts = ref.split("/");
  const kind = parts[parts.length - 2] ?? "checkpoint";
  return `${kind} ${basenamePath(ref)}`;
}
