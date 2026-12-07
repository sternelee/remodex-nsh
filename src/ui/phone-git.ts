// The turn's Git toolbar, ported.
//
// The Mac answers a handful of `git/*` methods; the phone's job is deciding
// which of them a repo state allows and rendering the phases of a stacked
// action (commit → push → PR) while it runs.

import type { JsonValue } from "../core/json";
import { asTrimmedString, isJsonObject } from "../core/json";

/** The bridge's progress method; a stacked action subscribes for its own id. */
export const GIT_STACKED_PROGRESS_METHOD = "git/stackedAction/progress";

export type GitRepoState =
  | "not_initialized"
  | "detached_head"
  | "no_upstream"
  | "dirty_and_behind"
  | "dirty"
  | "diverged"
  | "behind_only"
  | "ahead_only"
  | "up_to_date";

export interface PhoneGitStatus {
  isRepo: boolean;
  repoRoot: string | null;
  branch: string | null;
  tracking: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
  state: GitRepoState;
  canPush: boolean;
  files: Array<{ path: string; status: string }>;
}

export type TurnGitActionKind =
  | "initialize"
  | "syncNow"
  | "commit"
  | "push"
  | "commitAndPush"
  | "commitPushCreatePR"
  | "createPR"
  | "discardRuntimeChangesAndSync";

export type TurnGitPhase = "branch" | "generatingCommit" | "commit" | "push" | "createPR";
export type TurnGitPhaseStatus = "started" | "completed" | "skipped";

export interface TurnGitAction {
  kind: TurnGitActionKind;
  title: string;
  /** `git/runStackedAction` action name, or null for the plain flows. */
  stacked: string | null;
  /** Offered only when the folder is not a repo yet. */
  needsInit: boolean;
}

export const TURN_GIT_ACTIONS: TurnGitAction[] = [
  { kind: "initialize", title: "Initialize Git", stacked: null, needsInit: true },
  { kind: "syncNow", title: "Update", stacked: null, needsInit: false },
  { kind: "commit", title: "Commit", stacked: "commit", needsInit: false },
  { kind: "push", title: "Push", stacked: "push", needsInit: false },
  { kind: "commitAndPush", title: "Commit & Push", stacked: "commit_push", needsInit: false },
  { kind: "commitPushCreatePR", title: "Commit, Push & PR", stacked: "commit_push_pr", needsInit: false },
  { kind: "createPR", title: "Create PR", stacked: "create_pr", needsInit: false },
  { kind: "discardRuntimeChangesAndSync", title: "Discard Local Changes", stacked: null, needsInit: false },
];

const BY_KIND = new Map(TURN_GIT_ACTIONS.map((action) => [action.kind, action]));

export function gitAction(kind: TurnGitActionKind): TurnGitAction {
  const action = BY_KIND.get(kind);
  if (!action) throw new Error(`unknown git action ${kind}`);
  return action;
}

/** Bridge error codes, worded the way the original app words them. */
const GIT_ERROR_MESSAGES: Record<string, string> = {
  nothing_to_commit: "Nothing to commit.",
  nothing_to_push: "Nothing to push.",
  already_git_repository: "This folder is already inside a Git repository.",
  git_metadata_exists: "A .git entry already exists in this folder.",
  git_init_failed: "Could not initialize Git in this folder.",
  push_rejected: "Push rejected. Pull changes first.",
  branch_is_main: "Cannot operate on the main branch.",
  protected_branch: "This branch is protected.",
  branch_behind_remote: "Branch is behind remote. Pull first.",
  dirty_and_behind: "Uncommitted changes and branch is behind remote.",
  dirty_worktree: "Commit or stash local changes first.",
  checkout_conflict_dirty_tree: "Cannot switch branches: tracked local changes would be overwritten.",
  checkout_conflict_untracked_collision: "Cannot switch branches: untracked files would be overwritten.",
  checkout_branch_in_other_worktree: "Cannot switch branches: this branch is already open in another worktree.",
  pull_conflict: "Pull failed due to conflicts.",
  branch_exists: "Branch already exists.",
  invalid_branch_name: "Branch name is not valid for Git.",
  missing_branch_name: "Branch name is required.",
  branch_not_found: "That branch does not exist locally.",
  missing_branch: "Branch name is required.",
  missing_base_branch: "Base branch is required.",
  stash_pop_conflict: "Stash pop failed due to conflicts.",
  missing_local_repo: "Run `remodex up` from an existing local directory first.",
  missing_working_directory: "The selected local folder is not available on this device.",
  confirmation_required: "Confirmation is required for this action.",
};

export function gitErrorMessage(code: string | null | undefined, fallback = ""): string {
  const key = (code ?? "").trim();
  return GIT_ERROR_MESSAGES[key] ?? (fallback.trim() || "Git operation failed.");
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export function gitStatusFrom(value: JsonValue | null | undefined): PhoneGitStatus | null {
  if (!isJsonObject(value)) return null;
  const files = Array.isArray(value.files)
    ? value.files.flatMap((entry) => {
        if (!isJsonObject(entry)) return [];
        const path = asTrimmedString(entry.path);
        return path ? [{ path, status: asTrimmedString(entry.status) || "M" }] : [];
      })
    : [];
  const state = asTrimmedString(value.state) as GitRepoState;
  return {
    isRepo: value.isRepo === true,
    repoRoot: asTrimmedString(value.repoRoot) || null,
    branch: asTrimmedString(value.branch) || null,
    tracking: asTrimmedString(value.tracking) || null,
    dirty: value.dirty === true,
    ahead: count(value.ahead),
    behind: count(value.behind),
    state: state || (value.isRepo === true ? "up_to_date" : "not_initialized"),
    canPush: value.canPush === true,
    files,
  };
}

/** What the toolbar's status dot means, in words. */
export function gitSyncLabel(status: PhoneGitStatus | null): string {
  if (!status || !status.isRepo) return "Git is not initialized";
  switch (status.state) {
    case "detached_head":
      return "Detached HEAD";
    case "no_upstream":
      return "No upstream branch";
    case "dirty_and_behind":
      return "Uncommitted changes, behind remote";
    case "dirty":
      return "Uncommitted changes";
    case "diverged":
      return "Diverged from remote";
    case "behind_only":
      return "Behind remote";
    case "ahead_only":
      return "Ahead of remote";
    default:
      return "Repository up to date";
  }
}

/** One line for the card: branch, change count, and ahead/behind. */
export function gitStatusSummary(status: PhoneGitStatus | null): string {
  if (!status) return "No status yet.";
  if (!status.isRepo) return "This folder is not a Git repository.";
  const parts: string[] = [status.branch ?? "detached HEAD"];
  const changes = status.files.length;
  if (changes) parts.push(`${changes} changed file${changes === 1 ? "" : "s"}`);
  if (status.ahead) parts.push(`${status.ahead} ahead`);
  if (status.behind) parts.push(`${status.behind} behind`);
  return parts.join(" · ");
}

/**
 * Which actions the browser offers. Mirrors the original's rules: nothing but
 * Initialize in a non-repo, no commit with a clean tree, no push without a
 * remote or without something to push, and the destructive discard only when
 * there is something to discard.
 */
export function disabledGitActions(status: PhoneGitStatus | null): TurnGitActionKind[] {
  if (!status || !status.isRepo) {
    return TURN_GIT_ACTIONS.filter((action) => !action.needsInit).map((action) => action.kind);
  }
  const disabled: TurnGitActionKind[] = ["initialize"];
  const hasChanges = status.files.length > 0;
  const canPush = status.canPush && (status.ahead > 0 || status.state === "no_upstream");
  if (!hasChanges) {
    disabled.push("commit", "commitAndPush", "commitPushCreatePR", "discardRuntimeChangesAndSync");
  }
  if (!canPush) disabled.push("push", "commitAndPush");
  if (!canPush || !hasChanges) disabled.push("commitPushCreatePR");
  if (status.state === "detached_head") disabled.push("createPR");
  if (status.state === "up_to_date" && !hasChanges) disabled.push("syncNow");
  return disabled;
}

export function gitActionEnabled(status: PhoneGitStatus | null, kind: TurnGitActionKind): boolean {
  return !disabledGitActions(status).includes(kind);
}

/** Phases a stacked action will report, in the order the bridge emits them. */
export function plannedGitPhases(
  kind: TurnGitActionKind,
  options: { hasCustomCommitMessage?: boolean; featureBranch?: boolean; hasChanges?: boolean } = {}
): TurnGitPhase[] {
  const branch: TurnGitPhase[] = options.featureBranch ? ["branch"] : [];
  const commit: TurnGitPhase[] = options.hasCustomCommitMessage
    ? ["commit"]
    : ["generatingCommit", "commit"];
  const includeCommit = options.hasChanges !== false;
  switch (kind) {
    case "commit":
      return [...branch, ...commit];
    case "push":
      return ["push"];
    case "commitAndPush":
      return [...branch, ...(includeCommit ? commit : []), "push"];
    case "commitPushCreatePR":
      return [...branch, ...(includeCommit ? commit : []), "push", "createPR"];
    case "createPR":
      return ["createPR"];
    default:
      return [];
  }
}

const PHASE_TITLES: Record<TurnGitPhase, { active: string; pending: string; done: string }> = {
  branch: { active: "Preparing feature branch…", pending: "Prepare feature branch", done: "Feature branch ready" },
  generatingCommit: {
    active: "Generating commit message…",
    pending: "Generate commit message",
    done: "Commit message ready",
  },
  commit: { active: "Committing…", pending: "Commit", done: "Committed" },
  push: { active: "Pushing…", pending: "Push", done: "Pushed" },
  createPR: { active: "Creating PR…", pending: "Create PR", done: "PR created" },
};

/** The bridge names phases in camelCase; anything else is ignored. */
export function parseGitPhase(value: unknown): TurnGitPhase | null {
  const text = asTrimmedString(value);
  return text === "branch" || text === "commit" || text === "push" || text === "createPR" ? text : null;
}

export function parseGitPhaseStatus(value: unknown): TurnGitPhaseStatus | null {
  const text = asTrimmedString(value);
  return text === "started" || text === "completed" || text === "skipped" ? text : null;
}

export interface GitProgress {
  action: TurnGitActionKind;
  planned: TurnGitPhase[];
  current: TurnGitPhase | null;
  completed: TurnGitPhase[];
  skipped: TurnGitPhase[];
}

export function startGitProgress(kind: TurnGitActionKind, planned: TurnGitPhase[]): GitProgress {
  return { action: kind, planned, current: planned[0] ?? null, completed: [], skipped: [] };
}

/** Folds one `git/stackedAction/progress` event into the running progress. */
export function applyGitProgress(
  progress: GitProgress,
  phase: TurnGitPhase | null,
  status: TurnGitPhaseStatus | null
): GitProgress {
  if (!phase || !status) return progress;
  const done = progress.completed.includes(phase)
    ? progress.completed
    : status === "completed"
      ? [...progress.completed, phase]
      : progress.completed;
  const skipped = progress.skipped.includes(phase)
    ? progress.skipped
    : status === "skipped"
      ? [...progress.skipped, phase]
      : progress.skipped;
  let current = progress.current;
  if (status === "started") current = phase;
  else if (current === phase) {
    const next = progress.planned.find(
      (candidate) => !done.includes(candidate) && !skipped.includes(candidate)
    );
    current = next ?? null;
  }
  return { ...progress, current, completed: done, skipped };
}

/** The toast title while the action runs. */
export function gitProgressTitle(progress: GitProgress): string {
  if (progress.current) return PHASE_TITLES[progress.current].active;
  return gitAction(progress.action).title;
}

export interface GitPhaseLine {
  phase: TurnGitPhase;
  title: string;
  status: "pending" | "active" | "completed" | "skipped";
}

export function gitPhaseLines(progress: GitProgress): GitPhaseLine[] {
  return progress.planned.map((phase) => {
    const titles = PHASE_TITLES[phase];
    if (progress.completed.includes(phase)) return { phase, title: titles.done, status: "completed" };
    if (progress.skipped.includes(phase)) return { phase, title: `${titles.pending} (skipped)`, status: "skipped" };
    if (progress.current === phase) return { phase, title: titles.active, status: "active" };
    return { phase, title: titles.pending, status: "pending" };
  });
}

/** A stacked action's answer, reduced to the sentence the phone shows. */
export function gitActionResultSummary(
  kind: TurnGitActionKind,
  result: JsonValue | null | undefined
): string {
  const record = isJsonObject(result) ? result : null;
  const url = asTrimmedString(record?.pullRequestUrl) || asTrimmedString(record?.prUrl);
  switch (kind) {
    case "commit":
      return "Committed.";
    case "push":
      return "Pushed.";
    case "createPR":
      return url ? `Pull request opened: ${url}` : "Pull request opened.";
    case "commitAndPush":
      return "Committed and pushed.";
    case "commitPushCreatePR":
      return url ? `Committed, pushed, PR opened: ${url}` : "Committed, pushed, and a PR was opened.";
    case "initialize":
      return "Git initialized.";
    case "syncNow":
      return "Repository updated.";
    case "discardRuntimeChangesAndSync":
      return "Local changes discarded and the repository updated.";
  }
}
