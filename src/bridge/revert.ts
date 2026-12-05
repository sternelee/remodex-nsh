// Reverting an assistant turn: reverse-apply the unified patch the phone captured.
//
// Safety rules come from the reference bridge: refused when the patch is
// binary/rename/mode-only, when any touched file has staged changes, or when a
// reverse `git apply --3way` (falling back to a plain reverse apply) fails. Batch
// reverts validate the whole sequence in a sandbox repo first and restore a file
// backup if any step fails midway.

import { joinPath } from "../core/paths";
import type { JsonValue } from "../core/json";
import type { CheckpointFiles, CheckpointGit } from "./checkpoints";

export const REVERT_GIT_TIMEOUT_MS = 30_000;
export const NO_EXACT_PATCH_REASON = "No exact patch was captured.";
export const BINARY_PATCH_REASON = "Binary changes are not auto-revertable in v1.";
export const RENAME_PATCH_REASON =
  "Rename, mode-only, or symlink changes are not auto-revertable in v1.";
export const PATCH_DOES_NOT_APPLY = "Patch does not apply.";

export interface RevertError extends Error {
  errorCode: string;
  userMessage: string;
}

export function revertError(errorCode: string, userMessage: string): RevertError {
  const error = new Error(userMessage) as RevertError;
  error.errorCode = errorCode;
  error.userMessage = userMessage;
  return error;
}

export interface PatchConflict {
  path: string;
  message: string;
}

export interface PatchAnalysis {
  affectedFiles: string[];
  unsupportedReasons: string[];
}

export interface RevertPreviewResult {
  canRevert: boolean;
  affectedFiles: string[];
  conflicts: PatchConflict[];
  unsupportedReasons: string[];
  stagedFiles: string[];
  patchResults?: { id: string; canRevert?: boolean; applied?: boolean; unsupportedReasons?: string[] }[];
}

export interface RevertPatch {
  id: string;
  forwardPatch: string;
}

function uniqueSorted(values: (string | null | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))].sort();
}

export function splitPatchIntoChunks(patch: string): string[][] {
  const lines = patch.split("\n");
  const chunks: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line.startsWith("diff --git ") && current.length) {
      chunks.push(current);
      current = [];
    }
    current.push(line);
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export function normalizeDiffPath(rawPath: string): string {
  if (!rawPath) return "";
  if (rawPath.startsWith("a/") || rawPath.startsWith("b/")) return rawPath.slice(2);
  return rawPath;
}

export function extractPatchPath(lines: string[]): string {
  for (const line of lines) {
    if (line.startsWith("+++ ")) {
      const normalized = normalizeDiffPath(line.slice(4).trim());
      if (normalized && normalized !== "/dev/null") return normalized;
    }
  }
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const components = line.trim().split(/\s+/);
      if (components.length >= 4) return normalizeDiffPath(components[3]);
    }
  }
  return "";
}

export function analyzePatchChunk(lines: string[]): PatchAnalysis {
  const path = extractPatchPath(lines);
  const isBinary = lines.some(
    (line) => line.startsWith("Binary files ") || line === "GIT binary patch",
  );
  const isRenameOrModeOnly = lines.some(
    (line) =>
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line.startsWith("copy from ") ||
      line.startsWith("copy to ") ||
      line.startsWith("old mode ") ||
      line.startsWith("new mode ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("new file mode 120") ||
      line.startsWith("deleted file mode 120"),
  );
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }

  const unsupportedReasons: string[] = [];
  if (isBinary) unsupportedReasons.push(BINARY_PATCH_REASON);
  if (isRenameOrModeOnly) unsupportedReasons.push(RENAME_PATCH_REASON);
  if (
    !path ||
    (!additions && !deletions && !lines.includes("--- /dev/null") && !lines.includes("+++ /dev/null"))
  ) {
    if (!isBinary && !isRenameOrModeOnly) unsupportedReasons.push(NO_EXACT_PATCH_REASON);
  }
  return { affectedFiles: path ? [path] : [], unsupportedReasons };
}

export function analyzeUnifiedPatch(rawPatch: string): PatchAnalysis {
  const patch = rawPatch.trim();
  if (!patch) return { affectedFiles: [], unsupportedReasons: [NO_EXACT_PATCH_REASON] };
  const chunks = splitPatchIntoChunks(patch);
  if (!chunks.length) return { affectedFiles: [], unsupportedReasons: [NO_EXACT_PATCH_REASON] };

  const affectedFiles: string[] = [];
  const unsupported = new Set<string>();
  for (const chunk of chunks) {
    const analysis = analyzePatchChunk(chunk);
    affectedFiles.push(...analysis.affectedFiles);
    for (const reason of analysis.unsupportedReasons) unsupported.add(reason);
  }
  if (!affectedFiles.length) unsupported.add(NO_EXACT_PATCH_REASON);
  return {
    affectedFiles: uniqueSorted(affectedFiles),
    unsupportedReasons: [...unsupported].sort(),
  };
}

export function parseApplyConflicts(stderr: string): PatchConflict[] {
  const lines = String(stderr || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const conflictsByPath = new Map<string, PatchConflict>();
  for (const line of lines) {
    let path = "unknown";
    const patchFailed = line.match(/^error:\s+patch failed:\s+(.+?):\d+$/i);
    const doesNotApply = line.match(/^error:\s+(.+?):\s*patch does not apply$/i);
    if (patchFailed) path = patchFailed[1];
    else if (doesNotApply) path = doesNotApply[1];
    if (!conflictsByPath.has(path)) conflictsByPath.set(path, { path, message: line });
  }
  if (!conflictsByPath.size && lines.length) {
    return [{ path: "unknown", message: lines.join(" ") }];
  }
  return [...conflictsByPath.values()];
}

export function isFileLifecyclePatch(patchText: string): boolean {
  return String(patchText || "")
    .split("\n")
    .some((line) => line === "--- /dev/null" || line === "+++ /dev/null");
}

export function isIndexMismatch(result: { stdout: string; stderr: string }): boolean {
  const output = `${result.stderr || ""}\n${result.stdout || ""}`;
  return output.includes("does not match index");
}

export function resolveForwardPatch(params: Record<string, JsonValue>): string {
  const raw = typeof params.forwardPatch === "string" ? params.forwardPatch : "";
  if (!raw.trim()) {
    throw revertError("missing_patch", "The request must include a non-empty forwardPatch.");
  }
  return raw.endsWith("\n") ? raw : `${raw}\n`;
}

export function resolveForwardPatchBatch(params: Record<string, JsonValue>): RevertPatch[] {
  const rawPatches = Array.isArray(params.patches) ? params.patches : [];
  const patches: RevertPatch[] = [];
  rawPatches.forEach((raw, index) => {
    if (typeof raw === "string") {
      const patch = raw.endsWith("\n") ? raw : `${raw}\n`;
      if (patch.trim()) patches.push({ id: String(index), forwardPatch: patch });
      return;
    }
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const record = raw as Record<string, JsonValue>;
      const source = typeof record.forwardPatch === "string" ? record.forwardPatch : "";
      const patch = source.endsWith("\n") ? source : `${source}\n`;
      if (patch.trim()) {
        patches.push({
          id: typeof record.id === "string" ? record.id : String(index),
          forwardPatch: patch,
        });
      }
    }
  });
  if (!patches.length) {
    throw revertError("missing_patch", "The request must include at least one non-empty patch.");
  }
  return patches;
}

export interface RevertOperationsOptions {
  git: CheckpointGit;
  files: CheckpointFiles;
  /** Directory for temporary patch files and sandbox repos. */
  tempRoot: string;
  readStatus?: (cwd: string) => Promise<unknown>;
  now?: () => number;
}

export interface RevertOperations {
  revertPatchPreview(repoRoot: string, params: Record<string, JsonValue>): Promise<unknown>;
  revertPatchApply(repoRoot: string, params: Record<string, JsonValue>): Promise<unknown>;
  revertPatchBatchPreview(repoRoot: string, params: Record<string, JsonValue>): Promise<unknown>;
  revertPatchBatchApply(repoRoot: string, params: Record<string, JsonValue>): Promise<unknown>;
}

export function createRevertOperations(options: RevertOperationsOptions): RevertOperations {
  const now = options.now ?? (() => Date.now());
  const git = options.git;

  async function attempt(args: string[], cwd: string) {
    return git(args, cwd, { allowFailure: true });
  }

  async function status(cwd: string): Promise<JsonValue> {
    if (!options.readStatus) return null;
    try {
      return (await options.readStatus(cwd)) as JsonValue;
    } catch {
      return null;
    }
  }

  async function findStagedTargetedFiles(cwd: string, affectedFiles: string[]): Promise<string[]> {
    if (!affectedFiles.length) return [];
    const result = await attempt(["diff", "--name-only", "--cached", "--", ...affectedFiles], cwd);
    if (result.code !== 0) return [];
    return result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .sort();
  }

  async function runGitApply(cwd: string, args: string[], patchText: string) {
    const patchPath = joinPath(options.tempRoot, `revert-${now()}-${Math.random().toString(16).slice(2)}.patch`);
    await options.files.mkdir(options.tempRoot);
    await options.files.write(patchPath, patchText);
    try {
      const result = await attempt([...args, patchPath], cwd);
      return {
        ok: result.code === 0,
        stdout: result.stdout,
        stderr: result.stderr,
        applyArgs: args,
      };
    } finally {
      await options.files.remove(patchPath);
    }
  }

  async function checkReversePatch(cwd: string, patchText: string) {
    if (isFileLifecyclePatch(patchText)) {
      const plain = await runGitApply(cwd, ["apply", "--reverse", "--check"], patchText);
      return { ...plain, applyArgs: ["apply", "--reverse"] };
    }

    const threeWay = await runGitApply(cwd, ["apply", "--reverse", "--check", "--3way"], patchText);
    if (threeWay.ok) return { ...threeWay, applyArgs: ["apply", "--reverse", "--3way"] };
    if (!isIndexMismatch(threeWay)) return { ...threeWay, applyArgs: ["apply", "--reverse", "--3way"] };

    // `--3way` needs index and worktree to agree; assistant edits are usually unstaged.
    const plain = await runGitApply(cwd, ["apply", "--reverse", "--check"], patchText);
    return { ...plain, applyArgs: ["apply", "--reverse"] };
  }

  async function copyAffectedFiles(sourceRoot: string, destinationRoot: string, affectedFiles: string[]) {
    for (const relativePath of affectedFiles) {
      const bytes = await options.files.readBytes(joinPath(sourceRoot, relativePath));
      if (bytes === null) continue;
      await options.files.writeBytes(joinPath(destinationRoot, relativePath), bytes);
    }
  }

  async function createPatchSandbox(repoRoot: string, affectedFiles: string[]) {
    await options.files.mkdir(options.tempRoot);
    const sandboxRoot = await options.files.mkdtemp(joinPath(options.tempRoot, "revert-preview-"));
    await copyAffectedFiles(repoRoot, sandboxRoot, affectedFiles);
    await git(["init", "-q"], sandboxRoot);
    await git(["config", "user.email", "remodex@example.local"], sandboxRoot);
    await git(["config", "user.name", "Remodex"], sandboxRoot);
    await git(["add", "-A"], sandboxRoot);
    await git(["commit", "-qm", "snapshot", "--allow-empty"], sandboxRoot);
    return sandboxRoot;
  }

  async function createPatchBackup(repoRoot: string, affectedFiles: string[]) {
    await options.files.mkdir(options.tempRoot);
    const backupRoot = await options.files.mkdtemp(joinPath(options.tempRoot, "revert-backup-"));
    const entries: { relativePath: string; exists: boolean }[] = [];
    for (const relativePath of affectedFiles) {
      const bytes = await options.files.readBytes(joinPath(repoRoot, relativePath));
      entries.push({ relativePath, exists: bytes !== null });
      if (bytes === null) continue;
      await options.files.writeBytes(joinPath(backupRoot, relativePath), bytes);
    }
    return { root: backupRoot, entries };
  }

  async function resetTargetedFilesIndex(cwd: string, affectedFiles: string[]) {
    if (!affectedFiles.length) return;
    await git(["reset", "-q", "--", ...affectedFiles], cwd);
  }

  async function restorePatchBackup(repoRoot: string, backup: { root: string; entries: { relativePath: string; exists: boolean }[] }) {
    for (const entry of backup.entries) {
      const targetPath = joinPath(repoRoot, entry.relativePath);
      if (!entry.exists) {
        await options.files.remove(targetPath);
        continue;
      }
      const bytes = await options.files.readBytes(joinPath(backup.root, entry.relativePath));
      if (bytes === null) continue;
      await options.files.writeBytes(targetPath, bytes);
    }
    await resetTargetedFilesIndex(
      repoRoot,
      backup.entries.map((entry) => entry.relativePath),
    );
  }

  async function previewReversePatchSequence(repoRoot: string, patches: RevertPatch[], affectedFiles: string[]) {
    const sandboxRoot = await createPatchSandbox(repoRoot, affectedFiles);
    try {
      for (const patch of patches) {
        const check = await checkReversePatch(sandboxRoot, patch.forwardPatch);
        if (!check.ok) return { ...check, failedPatchId: patch.id };
        const applied = await runGitApply(sandboxRoot, check.applyArgs, patch.forwardPatch);
        if (!applied.ok) return { ...applied, failedPatchId: patch.id };
        await git(["add", "-A"], sandboxRoot);
      }
      return { ok: true, stdout: "", stderr: "", failedPatchId: null as string | null };
    } finally {
      await options.files.remove(sandboxRoot);
    }
  }

  async function applyReversePatchSequence(repoRoot: string, patches: RevertPatch[], affectedFiles: string[]) {
    const appliedPatchIds: string[] = [];
    const backup = await createPatchBackup(repoRoot, affectedFiles);
    try {
      for (const patch of patches) {
        const check = await checkReversePatch(repoRoot, patch.forwardPatch);
        if (!check.ok) {
          await restorePatchBackup(repoRoot, backup);
          return { ...check, appliedPatchIds, failedPatchId: patch.id };
        }
        const applied = await runGitApply(repoRoot, check.applyArgs, patch.forwardPatch);
        if (!applied.ok) {
          await restorePatchBackup(repoRoot, backup);
          return { ...applied, appliedPatchIds, failedPatchId: patch.id };
        }
        appliedPatchIds.push(patch.id);
      }
      return { ok: true, stdout: "", stderr: "", appliedPatchIds, failedPatchId: null as string | null };
    } finally {
      await options.files.remove(backup.root);
    }
  }

  async function revertPatchPreview(repoRoot: string, params: Record<string, JsonValue>): Promise<RevertPreviewResult> {
    const forwardPatch = resolveForwardPatch(params);
    const analysis = analyzeUnifiedPatch(forwardPatch);
    const stagedFiles = await findStagedTargetedFiles(repoRoot, analysis.affectedFiles);

    if (analysis.unsupportedReasons.length || stagedFiles.length) {
      return {
        canRevert: false,
        affectedFiles: analysis.affectedFiles,
        conflicts: [],
        unsupportedReasons: analysis.unsupportedReasons,
        stagedFiles,
      };
    }

    const check = await checkReversePatch(repoRoot, forwardPatch);
    const conflicts = check.ok
      ? []
      : parseApplyConflicts(check.stderr || check.stdout || PATCH_DOES_NOT_APPLY);
    return {
      canRevert: check.ok && conflicts.length === 0,
      affectedFiles: analysis.affectedFiles,
      conflicts,
      unsupportedReasons: [],
      stagedFiles,
    };
  }

  async function revertPatchApply(repoRoot: string, params: Record<string, JsonValue>) {
    const forwardPatch = resolveForwardPatch(params);
    const preview = await revertPatchPreview(repoRoot, params);
    if (!preview.canRevert) {
      return {
        success: false,
        revertedFiles: [],
        conflicts: preview.conflicts,
        unsupportedReasons: preview.unsupportedReasons,
        stagedFiles: preview.stagedFiles,
      };
    }

    const check = await checkReversePatch(repoRoot, forwardPatch);
    const applied = check.ok
      ? await runGitApply(repoRoot, check.applyArgs, forwardPatch)
      : check;
    if (!applied.ok) {
      return {
        success: false,
        revertedFiles: [],
        conflicts: parseApplyConflicts(applied.stderr || applied.stdout || PATCH_DOES_NOT_APPLY),
        unsupportedReasons: [],
        stagedFiles: [],
        status: await status(repoRoot),
      };
    }

    const affectedFiles = preview.affectedFiles;
    await resetTargetedFilesIndex(repoRoot, affectedFiles);
    return {
      success: true,
      revertedFiles: affectedFiles,
      conflicts: [],
      unsupportedReasons: [],
      stagedFiles: [],
      status: await status(repoRoot),
    };
  }

  async function revertPatchBatchPreview(repoRoot: string, params: Record<string, JsonValue>) {
    const patches = resolveForwardPatchBatch(params);
    const analyses = patches.map((patch) => analyzeUnifiedPatch(patch.forwardPatch));
    const affectedFiles = uniqueSorted(analyses.flatMap((analysis) => analysis.affectedFiles));
    const unsupportedReasons = uniqueSorted(
      analyses.flatMap((analysis) => analysis.unsupportedReasons),
    );
    const stagedFiles = await findStagedTargetedFiles(repoRoot, affectedFiles);

    if (unsupportedReasons.length || stagedFiles.length) {
      return {
        canRevert: false,
        affectedFiles,
        conflicts: [],
        unsupportedReasons,
        stagedFiles,
        patchResults: patches.map((patch, index) => ({
          id: patch.id,
          canRevert: analyses[index].unsupportedReasons.length === 0,
          unsupportedReasons: analyses[index].unsupportedReasons,
        })),
      };
    }

    const sequence = await previewReversePatchSequence(repoRoot, patches, affectedFiles);
    const conflicts = sequence.ok
      ? []
      : parseApplyConflicts(sequence.stderr || sequence.stdout || PATCH_DOES_NOT_APPLY);
    const canRevert = sequence.ok && conflicts.length === 0;
    return {
      canRevert,
      affectedFiles,
      conflicts,
      unsupportedReasons: [],
      stagedFiles,
      patchResults: patches.map((patch) => ({ id: patch.id, canRevert })),
    };
  }

  async function revertPatchBatchApply(repoRoot: string, params: Record<string, JsonValue>) {
    const patches = resolveForwardPatchBatch(params);
    const preview = await revertPatchBatchPreview(repoRoot, params);
    if (!preview.canRevert) {
      return {
        success: false,
        revertedFiles: [],
        conflicts: preview.conflicts,
        unsupportedReasons: preview.unsupportedReasons,
        stagedFiles: preview.stagedFiles,
        patchResults: preview.patchResults ?? [],
      };
    }

    const affectedFiles = preview.affectedFiles;
    const applied = await applyReversePatchSequence(repoRoot, patches, affectedFiles);
    if (!applied.ok) {
      return {
        success: false,
        revertedFiles: [],
        conflicts: parseApplyConflicts(applied.stderr || applied.stdout || PATCH_DOES_NOT_APPLY),
        unsupportedReasons: [],
        stagedFiles: [],
        patchResults: patches.map((patch) => ({
          id: patch.id,
          applied: applied.appliedPatchIds.includes(patch.id),
        })),
        status: await status(repoRoot),
      };
    }

    await resetTargetedFilesIndex(repoRoot, affectedFiles);
    return {
      success: true,
      revertedFiles: affectedFiles,
      conflicts: [],
      unsupportedReasons: [],
      stagedFiles: [],
      patchResults: patches.map((patch) => ({ id: patch.id, applied: true })),
      status: await status(repoRoot),
    };
  }

  return { revertPatchPreview, revertPatchApply, revertPatchBatchPreview, revertPatchBatchApply };
}
