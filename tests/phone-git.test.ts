// The turn Git toolbar's rules: which actions a repo state allows, and how a
// stacked action's progress reads.

import { expect, test } from "nsh/test";
import {
  applyGitProgress,
  disabledGitActions,
  gitActionEnabled,
  gitActionResultSummary,
  gitErrorMessage,
  gitPhaseLines,
  gitProgressTitle,
  gitStatusFrom,
  gitStatusSummary,
  gitSyncLabel,
  parseGitPhase,
  parseGitPhaseStatus,
  plannedGitPhases,
  startGitProgress,
} from "../src/ui/phone-git";

const status = (extra: Record<string, unknown> = {}) => ({
  isRepo: true,
  repoRoot: "/repo",
  branch: "main",
  tracking: "origin/main",
  dirty: false,
  ahead: 0,
  behind: 0,
  state: "up_to_date",
  canPush: true,
  files: [],
  ...extra,
});

test("a status reads the bridge's answer and keeps its shape", () => {
  const parsed = gitStatusFrom({
    ...status({ files: [{ path: "src/a.ts", status: "M" }, { status: "?" }, "junk"], ahead: 2, behind: -1 }),
  } as never);
  expect(parsed?.branch).toBe("main");
  expect(parsed?.files).toEqual([{ path: "src/a.ts", status: "M" }]);
  expect(parsed?.ahead).toBe(2);
  // A negative count is clamped rather than shown as "-1 behind".
  expect(parsed?.behind).toBe(0);
  expect(gitStatusSummary(parsed)).toBe("main · 1 changed file · 2 ahead");

  // No answer at all is not a repo.
  expect(gitStatusFrom(null)).toBe(null);
  expect(gitSyncLabel(null)).toBe("Git is not initialized");
  expect(gitStatusSummary(null)).toBe("No status yet.");

  const notRepo = gitStatusFrom({ isRepo: false } as never);
  expect(notRepo?.isRepo).toBe(false);
  expect(gitSyncLabel(notRepo)).toBe("Git is not initialized");
  expect(gitStatusSummary(notRepo)).toBe("This folder is not a Git repository.");
});

test("sync labels name the state the toolbar's dot shows", () => {
  const labels: Array<[string, string]> = [
    ["detached_head", "Detached HEAD"],
    ["no_upstream", "No upstream branch"],
    ["dirty_and_behind", "Uncommitted changes, behind remote"],
    ["dirty", "Uncommitted changes"],
    ["diverged", "Diverged from remote"],
    ["behind_only", "Behind remote"],
    ["ahead_only", "Ahead of remote"],
    ["up_to_date", "Repository up to date"],
  ];
  for (const [state, label] of labels) {
    expect(gitSyncLabel(gitStatusFrom(status({ state })) ?? null)).toBe(label);
  }
});

test("actions follow the repo state", () => {
  // A folder that is not a repo offers only Initialize.
  const fresh = gitStatusFrom({ isRepo: false } as never);
  expect(gitActionEnabled(fresh, "initialize")).toBe(true);
  expect(gitActionEnabled(fresh, "commit")).toBe(false);
  expect(disabledGitActions(fresh).length).toBe(7);

  // A clean repo: no commit, nothing to push, nothing to discard.
  const clean = gitStatusFrom(status() as never);
  const cleanDisabled = disabledGitActions(clean);
  expect(cleanDisabled).toContain("commit");
  expect(cleanDisabled).toContain("push");
  expect(cleanDisabled).toContain("discardRuntimeChangesAndSync");
  expect(cleanDisabled).toContain("syncNow");
  expect(gitActionEnabled(clean, "createPR")).toBe(true);

  // Dirty with an upstream: commit and discard are offered, push needs a commit.
  const dirty = gitStatusFrom(status({ dirty: true, state: "dirty", files: [{ path: "a.ts", status: "M" }] }) as never);
  expect(gitActionEnabled(dirty, "commit")).toBe(true);
  expect(gitActionEnabled(dirty, "discardRuntimeChangesAndSync")).toBe(true);
  expect(gitActionEnabled(dirty, "push")).toBe(false);
  expect(gitActionEnabled(dirty, "commitPushCreatePR")).toBe(false);

  // Dirty and ahead: the whole chain is available.
  const ahead = gitStatusFrom(
    status({ dirty: true, ahead: 1, state: "dirty", files: [{ path: "a.ts", status: "M" }] }) as never
  );
  expect(gitActionEnabled(ahead, "commitPushCreatePR")).toBe(true);

  // Detached HEAD does not offer a PR.
  const detached = gitStatusFrom(status({ state: "detached_head", branch: null }) as never);
  expect(gitActionEnabled(detached, "createPR")).toBe(false);
});

test("planned phases match the action, and progress folds events", () => {
  expect(plannedGitPhases("commit")).toEqual(["generatingCommit", "commit"]);
  expect(plannedGitPhases("commit", { hasCustomCommitMessage: true })).toEqual(["commit"]);
  expect(plannedGitPhases("commitAndPush", { hasCustomCommitMessage: true, featureBranch: true })).toEqual([
    "branch",
    "commit",
    "push",
  ]);
  expect(plannedGitPhases("commitAndPush", { hasChanges: false })).toEqual(["push"]);
  expect(plannedGitPhases("createPR")).toEqual(["createPR"]);
  expect(plannedGitPhases("syncNow")).toEqual([]);

  let progress = startGitProgress("commitAndPush", ["commit", "push"]);
  expect(progress.current).toBe("commit");
  expect(gitProgressTitle(progress)).toBe("Committing…");

  progress = applyGitProgress(progress, "commit", "started");
  progress = applyGitProgress(progress, "commit", "completed");
  // Finishing a phase advances to the next planned one.
  expect(progress.current).toBe("push");
  expect(progress.completed).toEqual(["commit"]);

  progress = applyGitProgress(progress, "push", "skipped");
  expect(progress.skipped).toEqual(["push"]);
  expect(progress.current).toBe(null);
  // With nothing running the title falls back to the action's own name.
  expect(gitProgressTitle(progress)).toBe("Commit & Push");
  expect(gitPhaseLines(progress).map((line) => `${line.phase}:${line.status}`)).toEqual([
    "commit:completed",
    "push:skipped",
  ]);
  // A repeated completion does not duplicate the phase.
  expect(applyGitProgress(progress, "commit", "completed").completed).toEqual(["commit"]);
  // Unknown phases and statuses are ignored.
  expect(applyGitProgress(progress, null, "completed")).toBe(progress);
  expect(parseGitPhase("commit")).toBe("commit");
  expect(parseGitPhase("Commit")).toBe(null);
  expect(parseGitPhaseStatus("completed")).toBe("completed");
  expect(parseGitPhaseStatus("done")).toBe(null);
});

test("results and bridge errors read in the user's language", () => {
  expect(gitActionResultSummary("commit", {})).toBe("Committed.");
  expect(gitActionResultSummary("push", {})).toBe("Pushed.");
  expect(gitActionResultSummary("createPR", { pullRequestUrl: "https://github.com/a/b/pull/1" })).toBe(
    "Pull request opened: https://github.com/a/b/pull/1"
  );
  expect(gitActionResultSummary("createPR", {})).toBe("Pull request opened.");
  expect(gitActionResultSummary("commitPushCreatePR", { prUrl: "https://x/pr/2" })).toContain("https://x/pr/2");
  expect(gitActionResultSummary("syncNow", null)).toBe("Repository updated.");

  expect(gitErrorMessage("nothing_to_commit")).toBe("Nothing to commit.");
  expect(gitErrorMessage("push_rejected")).toBe("Push rejected. Pull changes first.");
  expect(gitErrorMessage("branch_is_main")).toBe("Cannot operate on the main branch.");
  // An unknown code falls back to the bridge's own message, then to a generic one.
  expect(gitErrorMessage("something_new", "Bridge said this.")).toBe("Bridge said this.");
  expect(gitErrorMessage(undefined)).toBe("Git operation failed.");
});
