// FILE: phone-session-diff.ts
// Purpose: The whole-task diff badge: how much the current task has changed, counted
//          from its file-change rows, and restarting after a push landed.
// Layer: UI model
// Exports: SESSION_DIFF_SUMMARY_MAX_BYTES, MANUAL_PUSH_ITEM_ID, SessionDiffScope,
//          SessionDiffTotals, isPushResetText, isPushResetMessage, sessionDiffTotals
// Depends on: ./phone-diffs

import { parsePatchFiles } from "./phone-diffs";

/** A file-change body above this size is skipped rather than parsed on the phone. */
export const SESSION_DIFF_SUMMARY_MAX_BYTES = 128_000;

/** The item id the original writes on the hidden marker after a manual push. */
export const MANUAL_PUSH_ITEM_ID = "git.push.reset.marker";

/** `unpushed` counts only what happened after the latest push; `thread` counts it all. */
export type SessionDiffScope = "unpushed" | "thread";

export interface SessionDiffTotals {
  additions: number;
  deletions: number;
  /** How many distinct file-change rows contributed, not how many files. */
  distinctDiffs: number;
}

/** Just enough of a message row to count a diff without depending on the model. */
export interface SessionDiffMessage {
  id: string;
  role?: string | null;
  kind?: string | null;
  text: string;
  turnId?: string | null;
  itemId?: string | null;
}

const PUSH_RESET_PREFIXES = ["push completed on ", "commit & push completed."];

/** Push success text, which resets the badge; kept for legacy visible messages. */
export function isPushResetText(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  if (!normalized) return false;
  return PUSH_RESET_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/** The hidden marker wins; otherwise the legacy push-completed text does. */
export function isPushResetMessage(message: SessionDiffMessage): boolean {
  if ((message.role ?? "") !== "system") return false;
  if (message.itemId === MANUAL_PUSH_ITEM_ID) return true;
  return isPushResetText(message.text);
}

function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/**
 * Sums the file changes the task has made. Rows are deduped per turn so a row that
 * streamed and then finalized counts once, while the same edit in two turns counts
 * twice — which is what the original badge shows.
 */
export function sessionDiffTotals(
  messages: readonly SessionDiffMessage[],
  scope: SessionDiffScope = "unpushed"
): SessionDiffTotals | null {
  const start = (() => {
    if (scope === "thread") return 0;
    let lastPush = -1;
    messages.forEach((message, index) => {
      if (isPushResetMessage(message)) lastPush = index;
    });
    return lastPush + 1;
  })();

  const seen = new Set<string>();
  let additions = 0;
  let deletions = 0;
  let distinctDiffs = 0;

  for (let index = start; index < messages.length; index += 1) {
    const message = messages[index];
    if ((message.role ?? "") !== "system") continue;
    if ((message.kind ?? "") !== "fileChange") continue;
    const text = message.text ?? "";
    if (!text.trim()) continue;
    if (utf8Length(text) > SESSION_DIFF_SUMMARY_MAX_BYTES) continue;
    const files = parsePatchFiles(text);
    if (files.length === 0) continue;
    const summaryKey = files
      .map((file) => `${file.path}|${file.status}|${file.additions}|${file.deletions}`)
      .sort()
      .join(";");
    const turnScope = (message.turnId ?? "").trim() || `message-id:${message.id}`;
    const dedupeKey = `${turnScope}|${summaryKey}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    for (const file of files) {
      additions += file.additions;
      deletions += file.deletions;
    }
    distinctDiffs += 1;
  }

  if (additions === 0 && deletions === 0) return null;
  return { additions, deletions, distinctDiffs };
}

/** `+12 −3` with a file count, or null when the task changed nothing. */
export function sessionDiffLabel(totals: SessionDiffTotals | null): string | null {
  if (!totals) return null;
  const files = `${totals.distinctDiffs} ${totals.distinctDiffs === 1 ? "change" : "changes"}`;
  return `+${totals.additions} −${totals.deletions} · ${files}`;
}
