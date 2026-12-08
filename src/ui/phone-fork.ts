// FILE: phone-fork.ts
// Purpose: The two ways the original app forks a task: into the same project, or into a new worktree.
// Layer: UI model
// Exports: ForkDestination, FORK_DESTINATIONS, forkDestinationTitle, forkBranchName,
//          forkWorktreeParams, forkProjectPath
// Depends on: nothing

export type ForkDestination = "local" | "newWorktree";

export interface ForkDestinationOption {
  destination: ForkDestination;
  title: string;
  subtitle: string;
}

/** Labels are the original's, word for word. */
export const FORK_DESTINATIONS: ForkDestinationOption[] = [
  {
    destination: "local",
    title: "Fork into local",
    subtitle: "Continue in a new local thread",
  },
  {
    destination: "newWorktree",
    title: "Fork into new worktree",
    subtitle: "Continue in a new worktree",
  },
];

export function forkDestinationTitle(destination: ForkDestination): string {
  const found = FORK_DESTINATIONS.find((option) => option.destination === destination);
  return found ? found.title : FORK_DESTINATIONS[0].title;
}

/**
 * A branch name for the worktree fork. Git refuses spaces and a leading dash, so the
 * task title is folded into something `git worktree add -b` accepts.
 */
export function forkBranchName(source: { id: string; title?: string | null }): string {
  const slug = (source.title ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  if (slug) return `fork/${slug}`;
  const id = source.id.replace(/[^A-Za-z0-9]+/g, "").slice(0, 12) || "task";
  return `fork/${id}`;
}

/** `git/createWorktree` wants the repository, a new branch, and optionally a base. */
export function forkWorktreeParams(
  repoRoot: string,
  branchName: string,
  baseBranch?: string | null,
): { cwd: string; branchName: string; baseRef?: string } {
  const cwd = repoRoot.trim();
  if (!cwd) throw new Error("This task has no project folder to fork from.");
  const branch = branchName.trim();
  if (!branch) throw new Error("Name the branch to create before forking.");
  const params: { cwd: string; branchName: string; baseRef?: string } = { cwd, branchName: branch };
  const base = (baseBranch ?? "").trim();
  if (base) params.baseRef = base;
  return params;
}

/**
 * The runtime forks the conversation in its current project; moving the fork is a
 * separate `thread/settings/update` once the worktree exists.
 */
export function forkProjectPath(worktreePath: string | null | undefined): string | null {
  const path = (worktreePath ?? "").trim();
  return path ? path : null;
}
