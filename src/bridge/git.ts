import type { JsonObject } from "../core/json";
import { basenamePath, isPathInside, joinPath, normalizePath, resolvePath } from "../core/paths";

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

/** Runs `codex exec` with a JSON schema and returns the parsed object. */
export type StructuredCodexRunner = (request: {
  cwd: string;
  model: string;
  prompt: string;
  schema: Record<string, unknown>;
}) => Promise<Record<string, unknown>>;

/** Runs the GitHub CLI (`gh`) and returns stdout. */
export type GitHubCliRunner = (args: string[], cwd: string) => Promise<string>;

export interface GitWorktreeParams {
  name?: unknown;
  branchName?: unknown;
  path?: unknown;
  worktreePath?: unknown;
  branch?: unknown;
  baseRef?: unknown;
}

export interface GitCreateWorktreeResult {
  branch: string;
  worktreePath: string;
  alreadyExisted: boolean;
}

export interface GitCreateManagedWorktreeResult {
  worktreePath: string;
  alreadyExisted: boolean;
  baseBranch: string;
  headMode: "detached";
  transferredChanges: number;
}

export interface GitManagedWorktree {
  path: string;
  branch: string;
  isClean: boolean;
}

export interface GitOperationsOptions {
  runGit: GitRunner;
  /** Async on hosts without synchronous stat (the nsh sandbox). */
  isDirectory?: (path: string) => boolean | Promise<boolean>;
  /** Optional: powers commit-message and pull-request drafts. */
  runStructuredCodex?: StructuredCodexRunner;
  /** Optional: powers `git/createPullRequest`. */
  runGitHubCli?: GitHubCliRunner;
  readFile?: (path: string) => Promise<string>;
  /** Managed worktrees live under `${homeDir}/.remodex/worktrees`. */
  homeDir?: string;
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
  createWorktree(cwd: string, params?: GitWorktreeParams | null): Promise<GitCreateWorktreeResult>;
  createManagedWorktree(cwd: string, params?: GitWorktreeParams | null): Promise<GitCreateManagedWorktreeResult>;
  removeWorktree(cwd: string, params?: GitWorktreeParams | null): Promise<{ success: boolean; removedBranch: boolean; worktreePath: string }>;
  removeWorktreeSafely(cwd: string, params?: GitWorktreeParams | null): Promise<{ success: boolean; removedBranch: boolean; worktreePath: string }>;
  listManagedWorktrees(cwd: string): Promise<{ worktrees: GitManagedWorktree[] }>;
  remoteUrl(cwd: string): Promise<{ url: string; ownerRepo: string | null }>;
  log(cwd: string): Promise<{ commits: GitLogCommit[] }>;
  stash(cwd: string): Promise<{ success: boolean; message: string }>;
  stashPop(cwd: string): Promise<{ success: boolean; message: string }>;
  resetToRemote(cwd: string, params?: { confirm?: unknown } | null): Promise<{ success: boolean; status: GitStatus }>;
  branchesWithStatus(cwd: string): Promise<GitBranchesWithStatus>;
  generateCommitMessage(cwd: string, params?: { model?: unknown } | null): Promise<CommitDraft>;
  generatePullRequestDraft(cwd: string, params?: { model?: unknown; baseBranch?: unknown } | null): Promise<PullRequestDraft>;
  createPullRequest(cwd: string, params?: { title?: unknown; body?: unknown; baseBranch?: unknown; pushBeforeCreate?: unknown } | null): Promise<{
    url: string | null;
    alreadyExisted: boolean;
  }>;
  createFeatureBranch(cwd: string, params?: StackedActionParams | null): Promise<{ name: string }>;
  runStackedAction(
    cwd: string,
    params?: StackedActionParams | null,
    hooks?: { sendNotification?: (method: string, params: JsonObject) => void },
  ): Promise<StackedActionResult>;
}

/** Parameters accepted by `git/runStackedAction`. */
export interface StackedActionParams {
  action?: unknown;
  message?: unknown;
  commitMessage?: unknown;
  featureBranch?: unknown;
  featureBranchName?: unknown;
  branchName?: unknown;
  featureBranchPrefix?: unknown;
  progressId?: unknown;
  title?: unknown;
  body?: unknown;
  baseBranch?: unknown;
}

export interface StackedActionResult {
  action: StackedGitAction;
  branch: { status: string; name?: string };
  commit: { status: string; hash?: string; commitSha?: string; subject?: string; branch?: string; summary?: string };
  push: Record<string, unknown>;
  pr: { status?: string; url?: string | null; alreadyExisted?: boolean };
  status: GitStatus;
}

export interface GitLogCommit {
  hash: string;
  message: string;
  author: string;
  date: string;
}

export interface GitBranchesWithStatus {
  branches: string[];
  branchesCheckedOutElsewhere: string[];
  worktreePathByBranch: Record<string, string>;
  current: string;
  default: string | null;
  defaultBranch: string | null;
  localCheckoutPath: string | null;
  status: GitStatus;
}

export interface CommitDraft {
  subject: string;
  body: string;
  fullMessage: string;
}

export interface PullRequestDraft {
  title: string;
  body: string;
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
  const now = options.now ?? (() => Date.now());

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

  async function log(cwd: string): Promise<{ commits: GitLogCommit[] }> {
    const output = await git(cwd, ["log", "-20", "--format=%H%x00%s%x00%an%x00%aI"]).catch(() => "");
    const commits: GitLogCommit[] = [];
    for (const line of output.trim().split("\n")) {
      if (!line) continue;
      const [hash, message, author, date] = line.split("\0");
      commits.push({
        hash: (hash ?? "").substring(0, 7),
        message: message ?? "",
        author: author ?? "",
        date: date ?? "",
      });
    }
    return { commits };
  }

  async function stash(cwd: string): Promise<{ success: boolean; message: string }> {
    const output = await git(cwd, ["stash", "push", "--include-untracked"]);
    // git reports a no-op stash on stdout; that is not a failure.
    const saved = !output.includes("No local changes");
    return { success: saved, message: output.trim() };
  }

  async function stashPop(cwd: string): Promise<{ success: boolean; message: string }> {
    try {
      const output = await git(cwd, ["stash", "pop"]);
      return { success: true, message: output.trim() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw gitError("stash_pop_conflict", message || "Stash pop failed due to conflicts.");
    }
  }

  async function resetToRemote(
    cwd: string,
    params?: { confirm?: unknown } | null,
  ): Promise<{ success: boolean; status: GitStatus }> {
    if (params?.confirm !== "discard_runtime_changes") {
      throw gitError("confirmation_required", 'This action requires params.confirm === "discard_runtime_changes".');
    }
    const hasUpstream = await git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
      .then(() => true)
      .catch(() => false);
    if (hasUpstream) {
      await git(cwd, ["fetch"]).catch(() => "");
      await git(cwd, ["reset", "--hard", "@{u}"]);
    } else {
      await git(cwd, ["checkout", "--", "."]).catch(() => "");
    }
    await git(cwd, ["clean", "-fd"]).catch(() => "");
    return { success: true, status: await status(cwd) };
  }

  async function worktreePathByBranch(cwd: string): Promise<Record<string, string>> {
    const output = await git(cwd, ["worktree", "list", "--porcelain"]).catch(() => "");
    const map: Record<string, string> = {};
    let currentPath: string | null = null;
    for (const line of output.split("\n")) {
      if (line.startsWith("worktree ")) {
        currentPath = line.slice("worktree ".length).trim();
        continue;
      }
      if (line.startsWith("branch refs/heads/")) {
        const branch = line.slice("branch refs/heads/".length).trim();
        if (currentPath) map[branch] = currentPath;
      }
    }
    return map;
  }

  /** Registered worktrees: `git worktree list --porcelain`, including detached ones. */
  async function registeredWorktrees(cwd: string): Promise<Array<{ path: string; branch: string }>> {
    const output = await git(cwd, ["worktree", "list", "--porcelain"]).catch(() => "");
    const entries: Array<{ path: string; branch: string }> = [];
    let currentPath: string | null = null;
    let currentBranch = "";
    const flush = (): void => {
      if (currentPath) entries.push({ path: currentPath, branch: currentBranch });
      currentPath = null;
      currentBranch = "";
    };
    for (const line of output.split("\n")) {
      if (line.startsWith("worktree ")) {
        flush();
        currentPath = line.slice("worktree ".length).trim();
        continue;
      }
      if (line.startsWith("branch refs/heads/")) {
        currentBranch = line.slice("branch refs/heads/".length).trim();
      }
    }
    flush();
    return entries;
  }

  function managedWorktreesRoot(): string {
    const home = options.homeDir ?? "";
    return joinPath(home, ".remodex", "worktrees");
  }

  function isManagedWorktreePath(candidate: string): boolean {
    const root = managedWorktreesRoot();
    return Boolean(root) && isPathInside(root, candidate) && normalizePath(root) !== normalizePath(candidate);
  }

  function isValidBranchName(name: string): boolean {
    return /^[\w./-]+$/.test(name) && !name.startsWith("-") && !name.endsWith("/") && !name.includes("..");
  }

  function invalidBranchMessage(name: string): string {
    return `'${name}' is not a valid branch name.`;
  }

  function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error ?? "");
  }

  function normalizeBranchName(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
  }

  function managedWorktreePath(repoRoot: string, stamp: string): string {
    const project = basenamePath(repoRoot) || "project";
    return joinPath(managedWorktreesRoot(), project, stamp);
  }

  async function createWorktree(cwd: string, params?: GitWorktreeParams | null): Promise<GitCreateWorktreeResult> {
    const branch = normalizeBranchName(params?.name ?? params?.branchName);
    if (!branch) throw gitError("missing_branch_name", "Branch name is required.");
    if (!isValidBranchName(branch)) throw gitError("invalid_branch_name", invalidBranchMessage(branch));
    const registered = await registeredWorktrees(cwd);
    const existing = registered.find((entry) => entry.branch === branch);
    if (existing) {
      if (normalizePath(existing.path) === normalizePath(cwd)) {
        throw gitError("branch_already_open_here", `Branch '${branch}' is already open in this project.`);
      }
      return { branch, worktreePath: existing.path, alreadyExisted: true };
    }
    if (await localBranchExists(cwd, branch)) {
      throw gitError(
        "branch_exists",
        `Branch '${branch}' already exists locally. Choose another name or open that branch instead.`,
      );
    }
    const target = typeof params?.path === "string" && params.path.trim()
      ? resolvePath(cwd, params.path.trim())
      : managedWorktreePath(await repoRootOf(cwd), branch.replace(/[^\w.-]+/g, "-"));
    const baseRef = normalizeBranchName(params?.baseRef) || (await currentHeadRef(cwd));
    try {
      await git(cwd, ["worktree", "add", "-b", branch, target, baseRef]);
    } catch (error) {
      throw gitError("create_worktree_failed", messageOf(error) || "Failed to create worktree.");
    }
    return { branch, worktreePath: target, alreadyExisted: false };
  }

  async function createManagedWorktree(
    cwd: string,
    params?: GitWorktreeParams | null,
  ): Promise<GitCreateManagedWorktreeResult> {
    const root = await repoRootOf(cwd);
    const baseBranch = normalizeBranchName(params?.baseRef) || (await currentBranchName(cwd));
    const stamp = new Date(now()).toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
    let target = managedWorktreePath(root, stamp);
    let suffix = 1;
    while (await options.isDirectory?.(target)) {
      suffix += 1;
      target = managedWorktreePath(root, `${stamp}-${suffix}`);
    }
    const baseRef = normalizeBranchName(params?.baseRef) || (await currentHeadRef(cwd));
    try {
      await git(cwd, ["worktree", "add", "--detach", target, baseRef]);
    } catch (error) {
      throw gitError("create_worktree_failed", messageOf(error) || "Failed to create managed worktree.");
    }
    return { worktreePath: target, alreadyExisted: false, baseBranch, headMode: "detached", transferredChanges: 0 };
  }

  async function listManagedWorktrees(cwd: string): Promise<{ worktrees: GitManagedWorktree[] }> {
    const root = await repoRootOf(cwd).catch(() => "");
    const entries = await registeredWorktrees(root || cwd);
    const worktrees: GitManagedWorktree[] = [];
    for (const entry of entries) {
      if (!isManagedWorktreePath(entry.path)) continue;
      worktrees.push({ path: entry.path, branch: entry.branch, isClean: await isWorktreeClean(entry.path) });
    }
    return { worktrees };
  }

  async function isWorktreeClean(path: string): Promise<boolean> {
    try {
      const output = await git(path, ["status", "--porcelain"]);
      return output.trim().length === 0;
    } catch {
      return false;
    }
  }

  async function removeWorktree(
    cwd: string,
    params?: GitWorktreeParams | null,
    requireClean = false,
  ): Promise<{ success: boolean; removedBranch: boolean; worktreePath: string }> {
    const target = normalizeBranchName(params?.path ?? params?.worktreePath);
    if (!target) throw gitError("missing_worktree_path", "A worktree path is required.");
    const localRoot = await repoRootOf(cwd);
    if (normalizePath(localRoot) === normalizePath(target)) {
      throw gitError("cannot_remove_local_checkout", "Cannot remove the main local checkout.");
    }
    if (!isManagedWorktreePath(target)) {
      throw gitError("unmanaged_worktree", "Only managed worktrees can be removed automatically.");
    }
    const registration = (await registeredWorktrees(localRoot)).find(
      (entry) => normalizePath(entry.path) === normalizePath(target),
    );
    if (!registration) {
      throw gitError("worktree_not_registered", "This worktree is no longer registered with Git.");
    }
    const branch = normalizeBranchName(params?.branch);
    if (branch && registration.branch !== branch) {
      throw gitError("worktree_branch_mismatch", "The selected branch does not belong to this worktree.");
    }
    if (requireClean && !(await isWorktreeClean(target))) {
      throw gitError("worktree_dirty", "This worktree has uncommitted changes. Commit or stash them first.");
    }
    try {
      await git(localRoot, ["worktree", "remove", ...(requireClean ? [] : ["--force"]), target]);
    } catch (error) {
      throw gitError("remove_worktree_failed", messageOf(error) || "Failed to remove worktree.");
    }
    let removedBranch = false;
    if (branch && (await localBranchExists(localRoot, branch))) {
      try {
        await git(localRoot, ["branch", "-d", branch]);
        removedBranch = true;
      } catch {
        // Never discard commits unique to the worktree branch.
      }
    }
    return { success: true, removedBranch, worktreePath: target };
  }

  async function repoRootOf(cwd: string): Promise<string> {
    return (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  }

  async function currentHeadRef(cwd: string): Promise<string> {
    const head = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "");
    return head.trim() || "HEAD";
  }

  async function localBranchExists(cwd: string, branch: string): Promise<boolean> {
    try {
      await git(cwd, ["rev-parse", "--verify", `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  }

  async function branchesWithStatus(cwd: string): Promise<GitBranchesWithStatus> {
    const listed = await branches(cwd);
    const worktrees = await worktreePathByBranch(cwd);
    const root = listed.localCheckoutPath ?? cwd;
    return {
      ...listed,
      worktreePathByBranch: worktrees,
      status: await status(root),
    };
  }

  function writerModel(params?: { model?: unknown } | null): string {
    const requested = typeof params?.model === "string" ? params.model.trim() : "";
    return requested || DEFAULT_GIT_WRITER_MODEL;
  }

  function requireStructuredRunner(): StructuredCodexRunner {
    if (!options.runStructuredCodex) {
      throw gitError("codex_exec_unavailable", "Codex CLI is not available on this Mac.");
    }
    return options.runStructuredCodex;
  }

  async function commitDraftContext(cwd: string): Promise<{ branch: string; statusText: string; patch: string }> {
    const snapshot = await status(cwd);
    const statusText = [
      `Branch: ${snapshot.branch ?? "detached"}`,
      `Ahead: ${snapshot.ahead}`,
      `Files:`,
      ...snapshot.files.map((file) => `- ${file.path} (${file.status ?? "modified"})`),
    ].join("\n");
    const patch = truncateDraftPatch((await diff(cwd)).patch);
    return { branch: snapshot.branch ?? "detached", statusText, patch };
  }

  async function generateCommitMessage(
    cwd: string,
    params?: { model?: unknown } | null,
  ): Promise<CommitDraft> {
    const runner = requireStructuredRunner();
    const context = await commitDraftContext(cwd);
    const prompt = [
      "Write a git commit message for the staged and unstaged changes below.",
      "Reply with a concise imperative subject (max 60 characters), an optional body,",
      "and the full message joining them with a blank line.",
      "",
      context.statusText,
      "",
      "Patch:",
      context.patch || "(no textual changes)",
    ].join("\n");
    const draft = await runner({ cwd, model: writerModel(params), prompt, schema: { ...COMMIT_DRAFT_SCHEMA } });
    return normalizeCommitDraft(draft, context.branch);
  }

  async function generatePullRequestDraft(
    cwd: string,
    params?: { model?: unknown; baseBranch?: unknown } | null,
  ): Promise<PullRequestDraft> {
    const runner = requireStructuredRunner();
    const base = typeof params?.baseBranch === "string" && params.baseBranch.trim()
      ? params.baseBranch.trim()
      : (await branches(cwd)).defaultBranch;
    const context = await commitDraftContext(cwd);
    const commits = await git(cwd, ["log", `${base ?? "HEAD"}..HEAD`, "--format=%s"]).catch(() => "");
    const patch = truncateDraftPatch((await diff(cwd)).patch);
    const prompt = [
      `Write a pull request title and body for the changes on ${context.branch} versus ${base ?? "HEAD"}.`,
      "Use a short title and a body with a summary and a test plan.",
      "",
      "Commits:",
      commits.trim() || "(no commits yet)",
      "",
      context.statusText,
      "",
      "Patch:",
      patch || "(no textual changes)",
    ].join("\n");
    const draft = await runner({ cwd, model: writerModel(params), prompt, schema: { ...PULL_REQUEST_DRAFT_SCHEMA } });
    return normalizePullRequestDraft(draft, context.branch);
  }

  async function createPullRequest(
    cwd: string,
    params?: { title?: unknown; body?: unknown; baseBranch?: unknown; pushBeforeCreate?: unknown } | null,
  ): Promise<{ url: string | null; alreadyExisted: boolean }> {
    const runGh = options.runGitHubCli;
    if (!runGh) throw gitError("github_cli_unavailable", "The GitHub CLI (gh) is not available on this Mac.");
    const existing = await runGh(["pr", "view", "--json", "url"], cwd).catch(() => "");
    const existingUrl = parsePullRequestUrl(existing);
    if (existingUrl) return { url: existingUrl, alreadyExisted: true };

    const title = typeof params?.title === "string" ? params.title.trim() : "";
    const body = typeof params?.body === "string" ? params.body : "";
    const base = typeof params?.baseBranch === "string" ? params.baseBranch.trim() : "";
    const args = ["pr", "create"];
    if (title) args.push("--title", title);
    if (body) args.push("--body", body);
    if (base) args.push("--base", base);
    try {
      const output = await runGh(args, cwd);
      return { url: parsePullRequestUrl(output), alreadyExisted: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/already exists/i.test(message)) {
        const url = parsePullRequestUrl(message);
        return { url, alreadyExisted: true };
      }
      throw gitError("create_pull_request_failed", message || "Failed to create the pull request.");
    }
  }

  function normalizeStackedAction(rawAction: unknown): StackedGitAction {
    const action = typeof rawAction === "string" ? rawAction.trim() : "";
    const known = (STACKED_GIT_ACTIONS as readonly string[]).includes(action);
    if (!known) throw gitError("invalid_git_action", "Unknown git action.");
    return action as StackedGitAction;
  }

  async function branchExists(cwd: string, name: string): Promise<boolean> {
    return await git(cwd, ["rev-parse", "--verify", `refs/heads/${name}`]).then(() => true).catch(() => false);
  }

  async function defaultFeatureBranchName(cwd: string, params?: StackedActionParams | null): Promise<string> {
    const rawPrefix = typeof params?.featureBranchPrefix === "string" ? params.featureBranchPrefix.trim() : "";
    const prefix = rawPrefix || "remodex/mobile-pr";
    const stamp = new Date(now()).toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
    const base = `${prefix}-${stamp}`;
    let candidate = base;
    for (let index = 2; await branchExists(cwd, candidate); index += 1) {
      candidate = `${base}-${index}`;
    }
    return candidate;
  }

  async function createFeatureBranch(
    cwd: string,
    params?: StackedActionParams | null,
  ): Promise<{ name: string }> {
    const requested = firstNonEmptyLine(params?.featureBranchName ?? params?.branchName);
    const name = requested || await defaultFeatureBranchName(cwd, params);
    if (!/^[\w./-]+$/.test(name) || name.startsWith("-") || name.endsWith("/") || name.includes("..")) {
      throw gitError("invalid_branch_name", `'${name}' is not a valid branch name.`);
    }
    if (await branchExists(cwd, name)) {
      throw gitError("branch_exists", `Branch '${name}' already exists.`);
    }
    try {
      await git(cwd, ["checkout", "-b", name]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw gitError("create_branch_failed", message || "Failed to create branch.");
    }
    return { name };
  }

  async function currentBranchName(cwd: string): Promise<string> {
    const raw = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "");
    const name = raw.trim();
    return name && name !== "HEAD" ? name : "";
  }

  async function runStackedAction(
    cwd: string,
    params?: StackedActionParams | null,
    hooks: { sendNotification?: (method: string, params: JsonObject) => void } = {},
  ): Promise<StackedActionResult> {
    const action = normalizeStackedAction(params?.action);
    const progressId = typeof params?.progressId === "string" && params.progressId.trim()
      ? params.progressId.trim()
      : null;
    const emitPhase = (phase: string, status: string): void => {
      if (!progressId || !hooks.sendNotification) return;
      hooks.sendNotification(GIT_STACKED_PROGRESS_METHOD, { progressId, phase, status });
    };

    const initialStatus = await status(cwd);
    const wantsCommit = action === "commit" || action === "commit_push" || action === "commit_push_pr";
    const wantsPr = action === "create_pr" || action === "commit_push_pr";
    const result: StackedActionResult = {
      action,
      branch: { status: params?.featureBranch === true ? "created" : "skipped_not_requested" },
      commit: { status: "skipped_not_requested" },
      push: { status: "skipped_not_requested" },
      pr: { status: "skipped_not_requested" },
      status: initialStatus,
    };

    if (params?.featureBranch === true) {
      emitPhase("branch", "started");
      const created = await createFeatureBranch(cwd, params);
      result.branch = { status: "created", name: created.name };
      emitPhase("branch", "completed");
    }

    if (action === "push" && initialStatus.dirty) {
      throw gitError("dirty_worktree", "Commit or stash local changes before pushing.");
    }
    if (action === "create_pr" && initialStatus.dirty) {
      throw gitError("dirty_worktree", "Commit local changes before creating a PR.");
    }

    if (wantsCommit) {
      const beforeCommit = await status(cwd);
      if (beforeCommit.dirty) {
        emitPhase("commit", "started");
        const message = params?.commitMessage ?? params?.message;
        const committed = await commit(cwd, { message });
        result.commit = {
          status: "created",
          ...committed,
          commitSha: committed.hash,
          subject: firstNonEmptyLine(message),
        };
        emitPhase("commit", "completed");
      } else if (action === "commit") {
        throw gitError("nothing_to_commit", "Nothing to commit.");
      } else {
        result.commit = { status: "skipped_clean" };
        emitPhase("commit", "skipped");
      }
    }

    const beforePush = await status(cwd);
    const shouldPush = action === "push"
      || action === "commit_push"
      || action === "commit_push_pr"
      || (action === "create_pr" && (!beforePush.tracking || beforePush.ahead > 0));
    if (shouldPush) {
      if (action === "push" && !beforePush.canPush) {
        throw gitError("nothing_to_push", "Nothing to push.");
      }
      if (action === "commit_push" && result.commit.status === "skipped_clean" && !beforePush.canPush) {
        throw gitError("nothing_to_commit", "Nothing to commit or push.");
      }
      if (beforePush.dirty) {
        throw gitError("dirty_worktree", "Commit or stash local changes before pushing.");
      }
      emitPhase("push", "started");
      result.push = { state: "pushed", ...(await push(cwd) as Record<string, unknown>) };
      emitPhase("push", "completed");
    }

    if (wantsPr) {
      emitPhase("createPR", "started");
      result.pr = await createPullRequest(cwd, {
        title: params?.title,
        body: params?.body,
        baseBranch: params?.baseBranch,
        pushBeforeCreate: false,
      });
      emitPhase("createPR", "completed");
    }

    result.status = await status(cwd);
    return result;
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
    createWorktree,
    createManagedWorktree,
    removeWorktree: (cwd, params) => removeWorktree(cwd, params, false),
    removeWorktreeSafely: (cwd, params) => removeWorktree(cwd, params, true),
    listManagedWorktrees,
    remoteUrl,
    log,
    stash,
    stashPop,
    resetToRemote,
    branchesWithStatus,
    generateCommitMessage,
    generatePullRequestDraft,
    createPullRequest,
    createFeatureBranch,
    runStackedAction,
  };
}

/** Clips a patch so a huge diff never blows the draft prompt budget. */
export function truncateDraftPatch(patch: string): string {
  if (utf8Length(patch) <= GIT_DRAFT_PATCH_MAX_BYTES) return patch;
  const suffix = "\n\n[patch truncated]";
  // Keep the result inside the budget even though the marker adds bytes.
  const keep = Math.max(0, GIT_DRAFT_PATCH_MAX_BYTES - utf8Length(suffix));
  return `${patch.slice(0, keep)}${suffix}`;
}

function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** Falls back to the branch name when the model returns a partial draft. */
export function normalizeCommitDraft(draft: Record<string, unknown>, fallbackSubject = "Update files"): CommitDraft {
  const subject = typeof draft.subject === "string" && draft.subject.trim()
    ? draft.subject.trim().split("\n")[0].trim()
    : fallbackSubject;
  const body = typeof draft.body === "string" ? draft.body.trim() : "";
  const fullMessage = typeof draft.fullMessage === "string" && draft.fullMessage.trim()
    ? draft.fullMessage.trim()
    : body ? `${subject}\n\n${body}` : subject;
  return { subject, body, fullMessage };
}

export function normalizePullRequestDraft(
  draft: Record<string, unknown>,
  fallbackTitle = "Update files",
): PullRequestDraft {
  const title = typeof draft.title === "string" && draft.title.trim()
    ? draft.title.trim().split("\n")[0].trim()
    : fallbackTitle;
  const body = typeof draft.body === "string" ? draft.body.trim() : "";
  return { title, body };
}

/** Extracts the first GitHub pull-request URL from CLI output. */
export function parsePullRequestUrl(text: string): string | null {
  const match = text.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/i);
  return match ? match[0].trim() : null;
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
  "git/branchesWithStatus",
  "git/checkout",
  "git/createBranch",
  "git/remoteUrl",
  "git/log",
  "git/stash",
  "git/stashPop",
  "git/resetToRemote",
  "git/generateCommitMessage",
  "git/generatePullRequestDraft",
  "git/createPullRequest",
  "git/runStackedAction",
  "git/createWorktree",
  "git/createManagedWorktree",
  "git/removeWorktree",
  "git/removeWorktreeSafely",
  "git/listManagedWorktrees",
] as const;

/** Model/gh-backed git methods the bridge answers itself through `codex exec`. */
export const STACKED_GIT_ACTIONS = ["commit", "push", "create_pr", "commit_push", "commit_push_pr"] as const;
export type StackedGitAction = (typeof STACKED_GIT_ACTIONS)[number];
export const GIT_STACKED_PROGRESS_METHOD = "git/stackedAction/progress";

export const GIT_DRAFT_TIMEOUT_MS = 120_000;
export const DEFAULT_GIT_WRITER_MODEL = "gpt-5.4-mini";
export const GIT_DRAFT_PATCH_MAX_BYTES = 80_000;
export const GITHUB_CLI_TIMEOUT_MS = 120_000;

const COMMIT_DRAFT_SCHEMA = {
  type: "object",
  properties: {
    subject: { type: "string" },
    body: { type: "string" },
    fullMessage: { type: "string" },
  },
  required: ["subject", "body", "fullMessage"],
  additionalProperties: false,
} as const;

const PULL_REQUEST_DRAFT_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    body: { type: "string" },
  },
  required: ["title", "body"],
  additionalProperties: false,
} as const;

/** Methods this bridge deliberately leaves to the desktop runtime. */
export const GIT_FORWARDED_METHODS = [
  "git/transferManagedHandoff",
] as const;

/** First non-empty line of a commit message, trimmed. */
export function firstNonEmptyLine(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? "";
}
