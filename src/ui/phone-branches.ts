// FILE: phone-branches.ts
// Purpose: The task header's branch picker: which branch the task's checkout is on, which
//          ones it can switch to, and the params git needs for a switch or a new branch.
// Layer: UI model
// Exports: BranchPickerRow, branchPickerFrom, branchSwitchParams, branchCreateParams,
//          filterBranches
// Depends on: ../core/json

import { asArray, asObject, asTrimmedString } from "../core/json";

/** How many branches the picker offers before the reader has to search. */
export const BRANCH_PICKER_LIMIT = 8;

export interface BranchPickerRow {
  current: string | null;
  defaultBranch: string | null;
  branches: string[];
  /** Branches that sit in another worktree, so switching here would collide. */
  checkedOutElsewhere: string[];
}

/** Reads a `git/branches` reply; a missing reply is an empty picker, not an error. */
export function branchPickerFrom(reply: unknown): BranchPickerRow | null {
  const record = asObject(reply);
  if (!record) return null;
  const values = asArray(record.branches) ?? [];
  const branches = values
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter((value) => value.length > 0);
  const elsewhere = (asArray(record.branchesCheckedOutElsewhere) ?? [])
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter((value) => value.length > 0);
  const current = asTrimmedString(record.current) || null;
  const defaultBranch =
    asTrimmedString(record.defaultBranch) || asTrimmedString(record.default) || null;
  if (!current && branches.length === 0) return null;
  return { current, defaultBranch, branches, checkedOutElsewhere: elsewhere };
}

/** Case-insensitive substring filter, current branch first, capped for a phone list. */
export function filterBranches(row: BranchPickerRow, query: string, limit = BRANCH_PICKER_LIMIT): string[] {
  const needle = query.trim().toLowerCase();
  const matches = row.branches.filter((branch) => {
    if (branch === row.current) return false;
    return needle.length === 0 || branch.toLowerCase().includes(needle);
  });
  return matches.slice(0, Math.max(0, limit));
}

/** `git/checkout` needs a folder and a branch; both are validated before sending. */
export function branchSwitchParams(cwd: string | null, branch: string): { cwd: string; branch: string } {
  const folder = (cwd ?? "").trim();
  if (!folder) throw new Error("Open a task with a project folder before switching branches.");
  const name = branch.trim();
  if (!name) throw new Error("Choose a branch to switch to.");
  return { cwd: folder, branch: name };
}

/** A new branch starts from the current one, so the base defaults to `HEAD`. */
export function branchCreateParams(
  cwd: string | null,
  branch: string,
  baseBranch?: string | null
): { cwd: string; branch: string; baseBranch?: string } {
  const folder = (cwd ?? "").trim();
  if (!folder) throw new Error("Open a task with a project folder before creating a branch.");
  const name = branch.trim();
  if (!name) throw new Error("Name the branch to create.");
  const base = (baseBranch ?? "").trim();
  return base ? { cwd: folder, branch: name, baseBranch: base } : { cwd: folder, branch: name };
}

/** The rows the picker draws: the current branch, then the rest, then the blocked ones. */
export function branchPickerRows(row: BranchPickerRow, query = ""): Array<{ branch: string; state: "current" | "available" | "elsewhere" }> {
  const rows: Array<{ branch: string; state: "current" | "available" | "elsewhere" }> = [];
  if (row.current) rows.push({ branch: row.current, state: "current" });
  for (const branch of filterBranches(row, query)) {
    rows.push({
      branch,
      state: row.checkedOutElsewhere.includes(branch) ? "elsewhere" : "available",
    });
  }
  return rows;
}
