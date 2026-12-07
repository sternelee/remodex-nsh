// Undo a turn's file changes from the phone.
//
// The app-server reports each turn's diff (`turn/diff/updated`) but offers no
// revert; the original app reverse-applies that diff through the bridge, and the
// bridge answers with a preview that says whether it is safe. This module holds
// the phone-side view of that exchange: which turn owns which diff, and how a
// preview/apply result reads.

import type { JsonValue } from "../core/json";
import { asArray, asTrimmedString, isJsonObject } from "../core/json";

export interface PhoneRevertConflict {
  path: string;
  message: string;
}

export interface PhoneRevertPreview {
  canRevert: boolean;
  affectedFiles: string[];
  conflicts: PhoneRevertConflict[];
  unsupportedReasons: string[];
  stagedFiles: string[];
}

export interface PhoneRevertResult {
  success: boolean;
  revertedFiles: string[];
  conflicts: PhoneRevertConflict[];
  unsupportedReasons: string[];
  stagedFiles: string[];
}

/** One turn's captured diff, ready to be reverse-applied. */
export interface PhoneTurnDiff {
  turnId: string | null;
  diff: string;
}

function strings(value: unknown): string[] {
  return asArray(value)
    .map((entry) => asTrimmedString(entry))
    .filter((entry) => entry.length > 0);
}

/** Conflicts arrive as `{path,message}` or as bare `"path: message"` text. */
export function readConflicts(value: unknown): PhoneRevertConflict[] {
  const conflicts: PhoneRevertConflict[] = [];
  for (const entry of asArray(value)) {
    if (isJsonObject(entry)) {
      const path = asTrimmedString(entry.path);
      const message = asTrimmedString(entry.message) || asTrimmedString(entry.reason);
      if (path || message) conflicts.push({ path, message: message || "Patch does not apply." });
      continue;
    }
    const text = asTrimmedString(entry);
    if (!text) continue;
    const cut = text.indexOf(":");
    conflicts.push(
      cut > 0
        ? { path: text.slice(0, cut).trim(), message: text.slice(cut + 1).trim() }
        : { path: "", message: text }
    );
  }
  return conflicts;
}

export function revertPreviewFrom(value: JsonValue | null | undefined): PhoneRevertPreview {
  const record = isJsonObject(value) ? value : null;
  return {
    canRevert: record?.canRevert === true,
    affectedFiles: strings(record?.affectedFiles),
    conflicts: readConflicts(record?.conflicts),
    unsupportedReasons: strings(record?.unsupportedReasons),
    stagedFiles: strings(record?.stagedFiles),
  };
}

export function revertResultFrom(value: JsonValue | null | undefined): PhoneRevertResult {
  const record = isJsonObject(value) ? value : null;
  return {
    success: record?.success === true,
    revertedFiles: strings(record?.revertedFiles),
    conflicts: readConflicts(record?.conflicts),
    unsupportedReasons: strings(record?.unsupportedReasons),
    stagedFiles: strings(record?.stagedFiles),
  };
}

/**
 * The newest captured diff for a turn. A turn can publish several updates; the
 * last one is the diff that actually describes the finished turn.
 */
export function diffForTurn(diffs: PhoneTurnDiff[], turnId: string | null): string {
  if (!turnId) {
    const last = diffs[diffs.length - 1];
    return last?.diff ?? "";
  }
  for (let index = diffs.length - 1; index >= 0; index -= 1) {
    if (diffs[index]?.turnId === turnId) return diffs[index]?.diff ?? "";
  }
  return "";
}

/** Why a preview wants to stop, in the order a user can act on it. */
export function revertBlockReason(preview: PhoneRevertPreview): string {
  if (preview.stagedFiles.length) {
    return `Staged changes in ${preview.stagedFiles.join(", ")} — unstage them first.`;
  }
  if (preview.unsupportedReasons.length) return preview.unsupportedReasons.join(" ");
  if (preview.conflicts.length) {
    const first = preview.conflicts[0];
    if (!first) return "The patch does not apply any more.";
    return first.path
      ? `${first.path}: ${first.message}`
      : first.message || "The patch does not apply any more.";
  }
  return "";
}

/** One-line result for the phone's notice banner. */
export function revertSummary(result: PhoneRevertResult): string {
  if (!result.success) {
    const reason = revertBlockReason({
      canRevert: false,
      affectedFiles: [],
      conflicts: result.conflicts,
      unsupportedReasons: result.unsupportedReasons,
      stagedFiles: result.stagedFiles,
    });
    return reason ? `Revert failed — ${reason}` : "Revert failed.";
  }
  const count = result.revertedFiles.length;
  if (count === 0) return "Nothing to revert.";
  return `Reverted ${count} file${count === 1 ? "" : "s"}: ${result.revertedFiles.join(", ")}.`;
}

/** Files a revert would touch, for the confirmation copy. */
export function revertFileList(preview: PhoneRevertPreview): string {
  if (!preview.affectedFiles.length) return "No files";
  return preview.affectedFiles.join(", ");
}
