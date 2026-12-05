// Managed-worktree handoff (`git/transferManagedHandoff`).
//
// The original bridge shipped a thread's changes from a managed worktree back to
// the checkout the user has open in their desktop editor. It did that over a
// private desktop IPC channel. nsh has no such channel, so the same semantics are
// implemented directly on git: validate both sides, refuse a dirty destination,
// move the scoped patch, and carry untracked files across.

import type { JsonObject } from "../core/json";
import { dirnamePath, isPathInside, joinPath, normalizePath, resolvePath } from "../core/paths";
import { randomId } from "../core/encoding";

export const HANDOFF_METHOD = "git/transferManagedHandoff";

export interface HandoffGitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface HandoffOperations {
  transfer(params: JsonObject): Promise<JsonObject>;
}

export class HandoffError extends Error {
  readonly errorCode: string;
  readonly userMessage: string;
  constructor(errorCode: string, userMessage: string) {
    super(userMessage);
    this.errorCode = errorCode;
    this.userMessage = userMessage;
  }
}

function handoffError(errorCode: string, userMessage: string): HandoffError {
  return new HandoffError(errorCode, userMessage);
}

export function projectRelativePath(cwd: string, repoRoot: string): string {
  const root = normalizePath(repoRoot);
  const current = normalizePath(cwd);
  if (root === current) return ".";
  return isPathInside(root, current) ? current.slice(root.length).replace(/^\/+/, "") : ".";
}

export function createHandoffOperations(options: {
  git: (args: string[], cwd: string, init?: { allowFailure?: boolean }) => Promise<HandoffGitResult>;
  files: {
    isDirectory(path: string): Promise<boolean>;
    write(path: string, bytes: string): Promise<void>;
    remove(path: string): Promise<void>;
    readDir(path: string): Promise<string[]>;
    copy(source: string, target: string): Promise<void>;
    mkdir(path: string): Promise<void>;
  };
  tempRoot: string;
  now?: () => number;
}): HandoffOperations {
  const now = options.now ?? (() => Date.now());
  let counter = 0;

  async function requireRepoRoot(path: string, errorCode: string): Promise<string> {
    const result = await options.git(["rev-parse", "--show-toplevel"], path, { allowFailure: true });
    const root = result.stdout.trim();
    if (result.code !== 0 || !root) {
      throw handoffError(errorCode, "The selected folder is not inside a Git checkout.");
    }
    return normalizePath(root);
  }

  async function scopedStatus(repoRoot: string, relativePath: string): Promise<{ dirty: boolean; untracked: string[] }> {
    const result = await options.git(["status", "--porcelain", "--", relativePath], repoRoot, {
      allowFailure: true,
    });
    if (result.code !== 0) return { dirty: false, untracked: [] };
    const lines = result.stdout
      .split("\n")
      .map((line) => line.replace(/\r$/, ""))
      .filter((line) => line.trim().length > 0);
    const untracked = lines
      .filter((line) => line.startsWith("?? "))
      .map((line) => line.slice(3).trim())
      .filter(Boolean);
    return { dirty: lines.length > 0, untracked };
  }

  async function copyUntracked(
    sourceRoot: string,
    targetRoot: string,
    relativeRoot: string,
    untracked: string[]
  ): Promise<number> {
    let copied = 0;
    for (const relative of untracked) {
      const from = resolvePath(sourceRoot, relative);
      const to = resolvePath(targetRoot, relative);
      if (!isPathInside(sourceRoot, from) || !isPathInside(targetRoot, to)) continue;
      const targetExists = await options.files.isDirectory(to);
      if (targetExists) continue;
      await options.files.mkdir(dirnamePath(to)).catch(() => undefined);
      await options.files.copy(from, to);
      copied += 1;
    }
    void relativeRoot;
    return copied;
  }

  return {
    async transfer(params): Promise<JsonObject> {
      const targetPath =
        typeof params.targetPath === "string" && params.targetPath.trim()
          ? params.targetPath.trim()
          : typeof params.targetProjectPath === "string" && params.targetProjectPath.trim()
            ? params.targetProjectPath.trim()
            : "";
      if (!targetPath) throw handoffError("missing_handoff_target", "A handoff target path is required.");

      const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : "";
      if (!cwd) throw handoffError("missing_handoff_source", "The current handoff source is not available on this Mac.");
      if (!(await options.files.isDirectory(cwd).catch(() => false))) {
        throw handoffError("missing_handoff_source", "The current handoff source is not available on this Mac.");
      }
      if (!(await options.files.isDirectory(targetPath).catch(() => false))) {
        throw handoffError("missing_handoff_target", "The destination for this handoff is not available on this Mac.");
      }

      const sourceRoot = await requireRepoRoot(cwd, "missing_handoff_source");
      const targetRoot = await requireRepoRoot(targetPath, "missing_handoff_target");
      if (sourceRoot !== targetRoot) {
        throw handoffError(
          "handoff_target_mismatch",
          "The selected handoff destination belongs to a different checkout."
        );
      }
      if (normalizePath(cwd) === normalizePath(targetPath)) {
        return { success: true, targetPath: normalizePath(targetPath), transferredChanges: false };
      }

      const relativePath = projectRelativePath(cwd, sourceRoot);
      const sourceScope = await scopedStatus(sourceRoot, relativePath);
      if (!sourceScope.dirty) {
        return { success: true, targetPath: normalizePath(targetPath), transferredChanges: false };
      }
      const targetScope = await scopedStatus(targetRoot, projectRelativePath(targetPath, targetRoot));
      if (targetScope.dirty) {
        throw handoffError(
          "handoff_target_dirty",
          "The handoff destination already has uncommitted changes. Clean it up before moving this thread there."
        );
      }

      counter += 1;
      const patchPath = joinPath(options.tempRoot, `handoff-${now()}-${counter}-${randomId(6)}.patch`);
      const diff = await options.git(["diff", "--binary", "HEAD", "--", relativePath], sourceRoot, {
        allowFailure: true,
      });
      const staged = await options.git(["diff", "--binary", "--cached", "HEAD", "--", relativePath], sourceRoot, {
        allowFailure: true,
      });
      const patch = `${staged.stdout}${diff.stdout}`;
      const copiedUntrackedFiles = await copyUntracked(sourceRoot, targetRoot, relativePath, sourceScope.untracked);

      let transferredChanges = false;
      let appliedPatchBytes = 0;
      if (patch.trim()) {
        await options.files.mkdir(options.tempRoot).catch(() => undefined);
        await options.files.write(patchPath, patch);
        const applied = await options.git(
          ["apply", "--3way", "--whitespace=nowarn", patchPath],
          targetRoot,
          { allowFailure: true }
        );
        await options.files.remove(patchPath).catch(() => undefined);
        if (applied.code !== 0) {
          const detail = (applied.stderr || applied.stdout).trim().split("\n").at(-1) ?? "";
          throw handoffError(
            "handoff_apply_failed",
            detail ? `Could not move the changes: ${detail}` : "Could not move the changes to the destination."
          );
        }
        transferredChanges = true;
        appliedPatchBytes = patch.length;
      }

      const result: JsonObject = {
        success: true,
        targetPath: normalizePath(targetPath),
        transferredChanges: transferredChanges || copiedUntrackedFiles > 0,
        appliedPatchBytes,
        copiedUntrackedFiles,
      };
      return result;
    },
  };
}
