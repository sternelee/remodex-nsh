// Local git actions requested by the phone.
// Mirrors phodex-bridge/src/git-handler.js: the bridge runs git in the bound
// working directory and answers with the same result shapes the iPhone decodes.

export interface GitCommandResult {
  stdout: string;
  stderr: string;
}

export type GitRunner = (
  args: string[],
  cwd: string,
  options?: { timeoutMs?: number },
) => Promise<GitCommandResult>;

export const GIT_TIMEOUT_MS = 30_000;
export const GIT_EXEC_MAX_BUFFER_BYTES = 50 * 1024 * 1024;
export const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export class GitError extends Error {
  errorCode: string;
  userMessage: string;

  constructor(errorCode: string, userMessage: string) {
    super(userMessage);
    this.name = "GitError";
    this.errorCode = errorCode;
    this.userMessage = userMessage;
  }
}

export function gitError(errorCode: string, userMessage: string): GitError {
  return new GitError(errorCode, userMessage);
}

export interface GitFileChange {
  path: string;
  status: string;
}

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

export interface GitDiffTotals {
  additions: number;
  deletions: number;
  binaryFiles: number;
}

export interface GitStatus {
  isRepo: boolean;
  repoRoot: string | null;
  branch: string | null;
  tracking: string | null;
  dirty: boolean;
  hasHeadCommit: boolean;
  hasPushRemote: boolean;
  ahead: number;
  behind: number;
  localOnlyCommitCount: number;
  state: GitRepoState;
  canPush: boolean;
  publishedToRemote: boolean;
  files: GitFileChange[];
  diff: GitDiffTotals;
}

export function computeState(
  dirty: boolean,
  ahead: number,
  behind: number,
  detached: boolean,
  noUpstream: boolean,
): GitRepoState {
  if (detached) return "detached_head";
  if (noUpstream) return "no_upstream";
  if (dirty && behind > 0) return "dirty_and_behind";
  if (dirty) return "dirty";
  if (ahead > 0 && behind > 0) return "diverged";
  if (behind > 0) return "behind_only";
  if (ahead > 0) return "ahead_only";
  return "up_to_date";
}

export function nonRepositoryStatus(): GitStatus {
  return {
    isRepo: false,
    repoRoot: null,
    branch: null,
    tracking: null,
    dirty: false,
    hasHeadCommit: false,
    hasPushRemote: false,
    ahead: 0,
    behind: 0,
    localOnlyCommitCount: 0,
    state: "not_initialized",
    canPush: false,
    publishedToRemote: false,
    files: [],
    diff: { additions: 0, deletions: 0, binaryFiles: 0 },
  };
}

/** Parses `## main...origin/main [ahead 2, behind 1]` style porcelain headers. */
export function parseStatusBranchLine(line: string): {
  branch: string | null;
  tracking: string | null;
  detached: boolean;
  ahead: number;
  behind: number;
} {
  const text = typeof line === "string" ? line.replace(/^##\s*/, "").trim() : "";
  const detached = text.includes("HEAD detached") || text.includes("no branch") || text.startsWith("HEAD ");
  const bracket = text.indexOf("[");
  const main = bracket >= 0 ? text.slice(0, bracket).trim() : text;
  const counters = bracket >= 0 ? text.slice(bracket) : "";

  let branch: string | null = null;
  let tracking: string | null = null;
  if (!detached && main) {
    const dotDot = main.indexOf("...");
    if (dotDot >= 0) {
      branch = main.slice(0, dotDot).trim() || null;
      tracking = main.slice(dotDot + 3).trim() || null;
    } else {
      branch = main.replace(/^No commits yet on\s+/, "").trim() || null;
    }
  }

  const aheadMatch = counters.match(/ahead\s+(\d+)/);
  const behindMatch = counters.match(/behind\s+(\d+)/);
  return {
    branch,
    tracking,
    detached,
    ahead: aheadMatch ? Number(aheadMatch[1]) : 0,
    behind: behindMatch ? Number(behindMatch[1]) : 0,
  };
}

export function parseStatusFiles(output: string): GitFileChange[] {
  const lines = typeof output === "string" ? output.trim().split("\n").filter(Boolean) : [];
  // The first line is the branch header when present.
  const body = lines.length > 0 && lines[0].startsWith("##") ? lines.slice(1) : lines;
  return body.map((line) => ({
    path: line.substring(3).trim(),
    status: line.substring(0, 2).trim(),
  }));
}

export function parseTrackingRemoteName(tracking: string | null): string | null {
  if (!tracking) return null;
  const slash = tracking.indexOf("/");
  return slash > 0 ? tracking.slice(0, slash) : null;
}

export function parseDiffTotals(numstat: string): GitDiffTotals {
  const totals: GitDiffTotals = { additions: 0, deletions: 0, binaryFiles: 0 };
  const text = typeof numstat === "string" ? numstat : "";
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const [added, removed] = line.split("\t");
    if (added === "-" || removed === "-") {
      totals.binaryFiles += 1;
      continue;
    }
    const addCount = Number(added);
    const removeCount = Number(removed);
    if (Number.isFinite(addCount)) totals.additions += addCount;
    if (Number.isFinite(removeCount)) totals.deletions += removeCount;
  }
  return totals;
}

export interface GitOperationsOptions {
  runGit: GitRunner;
  /** Async on hosts without synchronous stat (the nsh sandbox). */
  isDirectory?: (path: string) => boolean | Promise<boolean>;
  now?: () => number;
}

export interface GitOperations {
  resolveCwd(params?: { cwd?: unknown; currentWorkingDirectory?: unknown } | null): Promise<string>;
  isInsideWorkTree(cwd: string): Promise<boolean>;
  status(cwd: string): Promise<GitStatus>;
  diff(cwd: string): Promise<{ patch: string }>;
  init(cwd: string): Promise<{ status: GitStatus }>;
  commit(cwd: string, params?: { message?: unknown } | null): Promise<{ hash: string; branch: string; summary: string }>;
  push(cwd: string): Promise<unknown>;
  pull(cwd: string): Promise<{ success: boolean; status: GitStatus }>;
  branches(cwd: string): Promise<{
    branches: string[];
    current: string;
    default: string | null;
    defaultBranch: string | null;
    localCheckoutPath: string | null;
    branchesCheckedOutElsewhere: string[];
  }>;
  checkout(cwd: string, params?: { branch?: unknown } | null): Promise<{ status: GitStatus }>;
  createBranch(cwd: string, params?: { name?: unknown } | null): Promise<{ status: GitStatus }>;
  remoteUrl(cwd: string): Promise<{ url: string; ownerRepo: string | null }>;
}

export function parseOwnerRepo(remoteUrl: string): string | null {
  const text = typeof remoteUrl === "string" ? remoteUrl.trim() : "";
  if (!text) return null;
  const scp = text.match(/^[\w.-]+@[\w.-]+:([\w.-]+\/[\w.-]+?)(?:\.git)?$/);
  if (scp) return scp[1].replace(/\.git$/, "");
  const url = text.match(/^[a-z]+:\/\/[^/]+\/(.+\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i);
  if (url) {
    const segments = text.replace(/\.git$/, "").replace(/\/$/, "").split("/");
    if (segments.length >= 2) return segments.slice(-2).join("/");
  }
  return null;
}

export function createGitOperations(options: GitOperationsOptions): GitOperations {
  const runGit = options.runGit;
  const isDirectory = options.isDirectory ?? (() => true);

  async function git(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<string> {
    const result = await runGit(args, cwd, { timeoutMs });
    return result.stdout ?? "";
  }

  async function resolveCwd(params?: { cwd?: unknown; currentWorkingDirectory?: unknown } | null): Promise<string> {
    const candidates = [params?.cwd, params?.currentWorkingDirectory];
    let requested: string | null = null;
    for (const candidate of candidates) {
      if (typeof candidate !== "string") continue;
      const trimmed = candidate.trim();
      if (trimmed) {
        requested = trimmed;
        break;
      }
    }
    if (!requested) {
      throw gitError("missing_working_directory", "Git actions require a bound local working directory.");
    }
    if (!(await isDirectory(requested))) {
      throw gitError("missing_working_directory", "The requested local working directory does not exist on this Mac.");
    }
    return requested;
  }

  async function isInsideWorkTree(cwd: string): Promise<boolean> {
    try {
      const output = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
      return output.trim() === "true";
    } catch {
      return false;
    }
  }

  async function resolveRepoRoot(cwd: string): Promise<string> {
    try {
      return (await git(cwd, ["rev-parse", "--show-toplevel"])).trim() || cwd;
    } catch {
      return cwd;
    }
  }

  async function status(cwd: string): Promise<GitStatus> {
    if (!(await isInsideWorkTree(cwd))) return nonRepositoryStatus();
    const porcelain = await git(cwd, ["status", "--porcelain=v1", "-b"]);
    const repoRoot = await resolveRepoRoot(cwd);
    const firstLine = porcelain.trim().split("\n").filter(Boolean)[0] ?? "";
    const header = parseStatusBranchLine(firstLine);
    const files = parseStatusFiles(porcelain);
    const dirty = files.length > 0;
    const noUpstream = header.tracking === null && !header.detached;

    let ahead = header.ahead;
    let behind = header.behind;
    if (header.tracking && ahead === 0 && behind === 0) {
      try {
        const counts = await git(repoRoot, ["rev-list", "--left-right", "--count", `HEAD...${header.tracking}`]);
        const [aheadCount, behindCount] = counts.trim().split(/\s+/);
        ahead = Number(aheadCount) || 0;
        behind = Number(behindCount) || 0;
      } catch {
        // Detached or unresolvable upstream: keep the porcelain counters.
      }
    }

    const hasHeadCommit = await git(repoRoot, ["rev-parse", "HEAD"]).then(() => true).catch(() => false);
    const hasPushRemote = header.tracking
      ? true
      : await git(repoRoot, ["remote"]).then((out) => out.trim().length > 0).catch(() => false);
    const publishedToRemote = !header.detached && Boolean(header.branch) && header.tracking !== null;
    const localOnlyCommitCount = hasHeadCommit && noUpstream
      ? await git(repoRoot, ["rev-list", "--count", "HEAD"]).then((out) => Number(out.trim()) || 0).catch(() => 0)
      : 0;
    const diff = await git(repoRoot, ["diff", "--numstat", "HEAD"]).then(parseDiffTotals).catch(() => ({
      additions: 0,
      deletions: 0,
      binaryFiles: 0,
    }));

    return {
      isRepo: true,
      repoRoot,
      branch: header.branch,
      tracking: header.tracking,
      dirty,
      hasHeadCommit,
      hasPushRemote,
      ahead,
      behind,
      localOnlyCommitCount,
      state: computeState(dirty, ahead, behind, header.detached, noUpstream),
      canPush: hasPushRemote && hasHeadCommit && (ahead > 0 || noUpstream) && !header.detached,
      publishedToRemote,
      files,
      diff,
    };
  }

  async function diff(cwd: string): Promise<{ patch: string }> {
    const repoRoot = await resolveRepoRoot(cwd);
    const tracked = await git(repoRoot, ["diff", "HEAD"]).catch(() => "");
    const staged = tracked ? "" : await git(repoRoot, ["diff", "--no-color"]).catch(() => "");
    const untrackedOutput = await git(repoRoot, ["ls-files", "--others", "--exclude-standard"]).catch(() => "");
    const untrackedPatches: string[] = [];
    for (const path of untrackedOutput.split("\n").map((line) => line.trim()).filter(Boolean)) {
      const patch = await git(repoRoot, ["diff", "--no-index", "--", "/dev/null", path]).catch(() => "");
      if (patch.trim()) untrackedPatches.push(patch.trim());
    }
    const patch = [tracked.trim() || staged.trim(), ...untrackedPatches].filter(Boolean).join("\n\n").trim();
    return { patch };
  }

  async function init(cwd: string): Promise<{ status: GitStatus }> {
    if (await isInsideWorkTree(cwd)) {
      throw gitError("already_git_repository", "This folder is already inside a Git repository.");
    }
    try {
      await git(cwd, ["init", "-b", "main"]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/unknown switch|unknown option|usage:/i.test(message)) {
        await git(cwd, ["init"]);
        await git(cwd, ["symbolic-ref", "HEAD", "refs/heads/main"]);
      } else {
        throw gitError("git_init_failed", message || "Git initialization failed.");
      }
    }
    return { status: await status(cwd) };
  }

  async function commit(
    cwd: string,
    params?: { message?: unknown } | null,
  ): Promise<{ hash: string; branch: string; summary: string }> {
    const rawMessage = typeof params?.message === "string" ? params.message.trim() : "";
    const message = rawMessage || "Changes from Codex";
    const statusCheck = await git(cwd, ["status", "--porcelain"]);
    if (!statusCheck.trim()) {
      throw gitError("nothing_to_commit", "Nothing to commit.");
    }
    await git(cwd, ["add", "-A"]);
    const output = await git(cwd, ["commit", "-m", message]);
    const hashMatch = output.match(/\[(\S+)\s+([a-f0-9]+)\]/);
    const summaryMatch = output.match(/\d+ files? changed/);
    return {
      hash: hashMatch ? hashMatch[2] : "",
      branch: hashMatch ? hashMatch[1] : "",
      summary: summaryMatch ? summaryMatch[0] : (output.split("\n").pop() ?? "").trim(),
    };
  }

  async function push(cwd: string): Promise<unknown> {
    const statusOutput = await git(cwd, ["status", "--porcelain=v1", "-b"]);
    const header = parseStatusBranchLine(statusOutput.trim().split("\n").filter(Boolean)[0] ?? "");
    const remotes = (await git(cwd, ["remote"]).catch(() => "")).trim();
    if (!remotes) {
      throw gitError("no_remote", "Add a Git remote before pushing.");
    }
    const remote = parseTrackingRemoteName(header.tracking) ?? "origin";
    const branch = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    try {
      const output = await git(cwd, ["push"]);
      return { success: true, output: output.trim() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/no upstream|has no upstream branch/i.test(message)) {
        const output = await git(cwd, ["push", "--set-upstream", remote, branch]);
        return { success: true, output: output.trim() };
      }
      throw gitError("push_failed", message || "Push failed.");
    }
  }

  async function pull(cwd: string): Promise<{ success: boolean; status: GitStatus }> {
    try {
      await git(cwd, ["pull", "--rebase"]);
      return { success: true, status: await status(cwd) };
    } catch (error) {
      await git(cwd, ["rebase", "--abort"]).catch(() => "");
      if (error instanceof GitError) throw error;
      throw gitError("pull_conflict", "Pull failed due to conflicts. Rebase aborted.");
    }
  }

  async function branches(cwd: string) {
    const output = await git(cwd, ["branch", "--no-color"]);
    const repoRoot = await resolveRepoRoot(cwd);
    let current = "";
    const names = new Set<string>();
    for (const line of output.trim().split("\n").filter(Boolean)) {
      const isCurrent = line.startsWith("*");
      if (line.includes(" -> ")) continue;
      let cleaned = line.replace(/^\*?\s*/, "").replace(/\s*\(.*\)$/, "").trim();
      // `git branch` also lists remote-tracking refs; the phone only switches locals.
      if (cleaned.startsWith("remotes/")) cleaned = cleaned.slice("remotes/".length);
      const slash = cleaned.indexOf("/");
      if (line.trim().startsWith("remotes/") && slash >= 0) continue;
      if (!cleaned) continue;
      if (cleaned.includes("HEAD detached") || cleaned === "(no branch)") {
        if (isCurrent) current = "HEAD";
        continue;
      }
      names.add(cleaned);
      if (isCurrent) current = cleaned;
    }
    if (!current) {
      const porcelain = await git(cwd, ["status", "--porcelain=v1", "-b"]).catch(() => "");
      const header = parseStatusBranchLine(porcelain.trim().split("\n").filter(Boolean)[0] ?? "");
      if (header.branch) {
        current = header.branch;
        names.add(header.branch);
      }
    }
    const resolved = Array.from(names).sort();
    let defaultBranch: string | null = null;
    const remoteHead = await git(repoRoot, ["symbolic-ref", "refs/remotes/origin/HEAD"]).catch(() => "");
    const fromRemote = remoteHead.trim().replace("refs/remotes/origin/", "");
    if (fromRemote) defaultBranch = fromRemote;
    else if (resolved.includes("main")) defaultBranch = "main";
    else if (resolved.includes("master")) defaultBranch = "master";
    return {
      branches: resolved,
      current,
      default: defaultBranch,
      defaultBranch,
      localCheckoutPath: repoRoot,
      branchesCheckedOutElsewhere: [],
    };
  }

  async function checkout(cwd: string, params?: { branch?: unknown } | null): Promise<{ status: GitStatus }> {
    const branch = typeof params?.branch === "string" ? params.branch.trim() : "";
    if (!branch) throw gitError("missing_branch", "Branch name is required.");
    try {
      await git(cwd, ["switch", branch]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("untracked working tree files would be overwritten")) {
        throw gitError("checkout_conflict_untracked_collision", "Cannot switch branches: untracked files would be overwritten.");
      }
      if (message.includes("local changes to the following files would be overwritten")) {
        throw gitError("checkout_conflict_dirty_tree", "Cannot switch branches: tracked local changes would be overwritten.");
      }
      if (message.includes("already used by worktree") || message.includes("already checked out at")) {
        throw gitError("checkout_conflict_worktree", "Cannot switch branches: the branch is checked out in another worktree.");
      }
      throw gitError("checkout_failed", message || "Checkout failed.");
    }
    return { status: await status(cwd) };
  }

  async function createBranch(cwd: string, params?: { name?: unknown } | null): Promise<{ status: GitStatus }> {
    const name = typeof params?.name === "string" ? params.name.trim() : "";
    if (!name) throw gitError("missing_branch_name", "Branch name is required.");
    if (!/^[\w./-]+$/.test(name) || name.startsWith("-") || name.endsWith("/") || name.includes("..")) {
      throw gitError("invalid_branch_name", `'${name}' is not a valid branch name.`);
    }
    const localExists = await git(cwd, ["rev-parse", "--verify", `refs/heads/${name}`]).then(() => true).catch(() => false);
    if (localExists) throw gitError("branch_exists", `Branch '${name}' already exists.`);
    const remoteExists = await git(cwd, ["rev-parse", "--verify", `refs/remotes/origin/${name}`]).then(() => true).catch(() => false);
    if (remoteExists) {
      throw gitError(
        "branch_exists",
        `Branch '${name}' already exists on origin. Check it out locally instead of creating a new branch.`,
      );
    }
    try {
      await git(cwd, ["switch", "-c", name]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("already exists")) throw gitError("branch_exists", `Branch '${name}' already exists.`);
      throw gitError("create_branch_failed", message || "Failed to create branch.");
    }
    return { status: await status(cwd) };
  }

  async function remoteUrl(cwd: string): Promise<{ url: string; ownerRepo: string | null }> {
    const url = (await git(cwd, ["config", "--get", "remote.origin.url"]).catch(() => "")).trim();
    return { url, ownerRepo: parseOwnerRepo(url) };
  }

  return {
    resolveCwd,
    isInsideWorkTree,
    status,
    diff,
    init,
    commit,
    push,
    pull,
    branches,
    checkout,
    createBranch,
    remoteUrl,
  };
}

/** Bridge-owned git methods that the router can answer without Codex. */
export const GIT_LOCAL_METHODS = [
  "git/status",
  "git/init",
  "git/diff",
  "git/commit",
  "git/push",
  "git/pull",
  "git/branches",
  "git/checkout",
  "git/createBranch",
  "git/remoteUrl",
] as const;

/** Methods this bridge deliberately leaves to Codex (model/gh-backed). */
export const GIT_FORWARDED_METHODS = [
  "git/generateCommitMessage",
  "git/generatePullRequestDraft",
  "git/createPullRequest",
  "git/runStackedAction",
  "git/log",
  "git/stash",
  "git/stashPop",
  "git/resetToRemote",
  "git/createWorktree",
  "git/createManagedWorktree",
  "git/removeWorktree",
  "git/removeWorktreeSafely",
  "git/listManagedWorktrees",
  "git/transferManagedHandoff",
  "git/branchesWithStatus",
] as const;
