// Managed worktrees, as the task screen shows them.
//
// The Mac owns them (`git/listManagedWorktrees`, `git/createManagedWorktree`,
// `git/removeWorktreeSafely`); this only reads the replies and phrases them, so
// the phone never guesses what a removal would destroy.

import { basenamePath } from "../core/paths";
import { asArray, asObject, asTrimmedString } from "../core/json";
import type { JsonValue } from "../core/json";

export interface WorktreeRow {
  path: string;
  /** The folder name, which is what the row shows. */
  name: string;
  branch: string | null;
  dirty: boolean;
}

/** Reads `{worktrees: [...]}` (or a bare array) into rows, skipping pathless entries. */
export function worktreeRows(value: JsonValue | null | undefined): WorktreeRow[] {
  if (value === null || value === undefined) return [];
  const record = asObject(value);
  const list = record ? asArray(record.worktrees ?? record.items) : asArray(value);
  const rows: WorktreeRow[] = [];
  for (const entry of list) {
    const item = asObject(entry);
    if (!item) continue;
    const path = asTrimmedString(item.path ?? item.worktreePath);
    if (!path) continue;
    const branch = asTrimmedString(item.branch) || null;
    const clean = item.isClean ?? item.clean;
    rows.push({
      path,
      name: basenamePath(path) || path,
      branch,
      // A missing cleanliness flag is treated as dirty: refusing to remove is safe.
      dirty: clean === true ? false : clean === false ? true : true,
    });
  }
  return rows;
}

/** `name` plus the branch the checkout is on, when it has one. */
export function worktreeLabel(row: WorktreeRow): string {
  return row.branch ? `${row.name} · ${row.branch}` : row.name;
}

export function worktreeStatusLine(row: WorktreeRow): string {
  return row.dirty ? "Uncommitted changes" : "Clean";
}

/** Only a clean checkout is offered for removal; the Mac enforces the same rule. */
export function canRemoveWorktree(row: WorktreeRow): boolean {
  return row.path.length > 0 && !row.dirty;
}

/**
 * A branch name a worktree can be created on: no `refs/heads/` prefix, no
 * whitespace or `..`, and never something that looks like a flag.
 */
export function normalizeWorktreeBranch(text: string): string | null {
  const trimmed = text.trim().replace(/^refs\/heads\//, "");
  if (!trimmed) return null;
  if (trimmed.startsWith("-") || trimmed.endsWith("/") || trimmed.includes("..")) return null;
  if (!/^[\w./-]+$/.test(trimmed)) return null;
  return trimmed;
}

/** What to say after `git/createManagedWorktree`. */
export function worktreeCreatedNotice(value: JsonValue | null): string {
  const record = asObject(value);
  const path = record ? asTrimmedString(record.worktreePath) : "";
  const name = path ? basenamePath(path) || path : "";
  if (!name) return "The Mac did not report the new worktree.";
  if (record?.alreadyExisted === true) return `${name} already existed — opened it instead.`;
  return `Created ${name}.`;
}

/** What to say after `git/removeWorktreeSafely`. */
export function worktreeRemovedNotice(value: JsonValue | null): string {
  const record = asObject(value);
  const path = record ? asTrimmedString(record.worktreePath) : "";
  const name = path ? basenamePath(path) || path : "";
  const branchDropped = record?.removedBranch === true;
  if (!name) return "The Mac did not report which worktree it removed.";
  return branchDropped ? `Removed ${name} and its branch.` : `Removed ${name}.`;
}

/** The hint above the list: what these checkouts are and what removing one does. */
export function worktreePanelHint(rows: WorktreeRow[]): string {
  if (!rows.length) return "No managed worktrees for this project.";
  const dirty = rows.filter((row) => row.dirty).length;
  const base = `${rows.length} managed ${rows.length === 1 ? "worktree" : "worktrees"}.`;
  return dirty
    ? `${base} ${dirty} ${dirty === 1 ? "has" : "have"} uncommitted changes, so removal is disabled there.`
    : `${base} Removing one deletes the checkout and its branch.`;
}
