// Draft generation, log, stash and pull-request methods answered by the bridge.
import { expect, test } from "nsh/test";

import {
  createGitOperations,
  normalizeCommitDraft,
  normalizePullRequestDraft,
  parsePullRequestUrl,
  truncateDraftPatch,
  GIT_DRAFT_PATCH_MAX_BYTES,
  GIT_LOCAL_METHODS,
} from "../src/bridge/git";
import type { GitRunner } from "../src/bridge/git";

interface Calls {
  args: string[][];
}

function fakeGit(responses: Record<string, string | Error>, calls: Calls): GitRunner {
  return (args, _cwd) => {
    calls.args.push(args);
    const key = args.join(" ");
    const match = Object.keys(responses).find((pattern) => key === pattern || key.startsWith(pattern));
    if (!match) return Promise.resolve({ stdout: "", stderr: "" });
    const value = responses[match];
    if (value instanceof Error) return Promise.reject(value);
    return Promise.resolve({ stdout: value, stderr: "" });
  };
}

function statusFixture(branch = "main"): Record<string, string> {
  return {
    "rev-parse --is-inside-work-tree": "true\n",
    "status --porcelain=v1 -b": `## ${branch}...origin/${branch} [ahead 2]\n M src/a.ts\n?? notes.md\n`,
    "rev-parse --show-toplevel": "/repo\n",
    "rev-parse --verify HEAD": "abc123\n",
    "diff --numstat HEAD": "10\t2\tsrc/a.ts\n",
  };
}

test("git log parses the newest twenty commits", async () => {
  const calls: Calls = { args: [] };
  const git = createGitOperations({
    runGit: fakeGit({
      "log -20 --format=%H%x00%s%x00%an%x00%aI": [["abcdef1234567", "Add bridge", "Ada", "2026-01-02T03:04:05Z"], ["1234567890abc", "Fix tests", "Bo", "2026-01-01T00:00:00Z"]].map((fields) => fields.join("\0")).join("\n") + "\n",
    }, calls),
  });
  const logged = await git.log("/repo");
  expect(logged.commits.length).toBe(2);
  expect(logged.commits[0]).toEqual({ hash: "abcdef1", message: "Add bridge", author: "Ada", date: "2026-01-02T03:04:05Z" });
  expect(logged.commits[1].hash).toBe("1234567");
});

test("stash reports whether anything was actually saved", async () => {
  const calls: Calls = { args: [] };
  const saved = createGitOperations({
    runGit: fakeGit({ "stash push --include-untracked": "Saved working directory\n" }, calls),
  });
  expect(await saved.stash("/repo")).toEqual({ success: true, message: "Saved working directory" });

  const empty = createGitOperations({
    runGit: fakeGit({ "stash push --include-untracked": "No local changes to save\n" }, calls),
  });
  expect((await empty.stash("/repo")).success).toBe(false);
});

test("stash pop maps conflicts to a git error", async () => {
  const calls: Calls = { args: [] };
  const git = createGitOperations({
    runGit: fakeGit({ "stash pop": new Error("CONFLICT (content): Merge conflict in src/a.ts") }, calls),
  });
  await expect(git.stashPop("/repo")).rejects.toMatchObject({ errorCode: "stash_pop_conflict" });
});

test("reset to remote requires explicit confirmation and cleans afterwards", async () => {
  const calls: Calls = { args: [] };
  const git = createGitOperations({ runGit: fakeGit({ ...statusFixture() }, calls) });
  await expect(git.resetToRemote("/repo", {})).rejects.toMatchObject({ errorCode: "confirmation_required" });

  await git.resetToRemote("/repo", { confirm: "discard_runtime_changes" });
  const joined = calls.args.map((args) => args.join(" "));
  expect(joined).toContain("fetch");
  expect(joined).toContain("reset --hard @{u}");
  expect(joined).toContain("clean -fd");
});

test("branches with status includes worktree checkout paths", async () => {
  const calls: Calls = { args: [] };
  const git = createGitOperations({
    runGit: fakeGit({
      ...statusFixture(),
      "branch --format=%(refname:short)": "main\nfeature/x\n",
      "rev-parse --abbrev-ref HEAD": "main\n",
      "symbolic-ref refs/remotes/origin/HEAD": "refs/remotes/origin/main\n",
      "worktree list --porcelain": "worktree /repo\nbranch refs/heads/main\n\nworktree /wt/feature\nbranch refs/heads/feature/x\n",
    }, calls),
  });
  const listed = await git.branchesWithStatus("/repo");
  expect(listed.current).toBe("main");
  expect(listed.defaultBranch).toBe("main");
  expect(listed.worktreePathByBranch["feature/x"]).toBe("/wt/feature");
  expect(listed.status.dirty).toBe(true);
  expect(listed.status.ahead).toBe(2);
});

test("commit drafts are generated through the injected codex exec runner", async () => {
  const calls: Calls = { args: [] };
  const prompts: string[] = [];
  const git = createGitOperations({
    runGit: fakeGit({ ...statusFixture() }, calls),
    runStructuredCodex: (request) => {
      prompts.push(request.prompt);
      expect(request.schema.type).toBe("object");
      return Promise.resolve({
        subject: "Wire the bridge\nignored second line",
        body: "Explain the change.",
        fullMessage: "Wire the bridge\n\nExplain the change.",
      });
    },
  });
  const draft = await git.generateCommitMessage("/repo", { model: "gpt-5.4-mini" });
  expect(draft.subject).toBe("Wire the bridge");
  expect(draft.body).toBe("Explain the change.");
  expect(prompts[0]).toContain("Branch: main");
  expect(prompts[0]).toContain("src/a.ts");
});

test("draft generation fails cleanly without a codex exec runner", async () => {
  const git = createGitOperations({ runGit: fakeGit({ ...statusFixture() }, { args: [] }) });
  await expect(git.generateCommitMessage("/repo")).rejects.toMatchObject({ errorCode: "codex_exec_unavailable" });
  await expect(git.generatePullRequestDraft("/repo")).rejects.toMatchObject({ errorCode: "codex_exec_unavailable" });
});

test("pull-request drafts summarise commits against the base branch", async () => {
  const prompts: string[] = [];
  const git = createGitOperations({
    runGit: fakeGit({
      ...statusFixture(),
      "branch --format=%(refname:short)": "feature/x\n",
      "rev-parse --abbrev-ref HEAD": "feature/x\n",
      "symbolic-ref refs/remotes/origin/HEAD": "refs/remotes/origin/main\n",
      "log main..HEAD --format=%s": "Add bridge\nDocument bridge\n",
    }, { args: [] }),
    runStructuredCodex: (request) => {
      prompts.push(request.prompt);
      return Promise.resolve({ title: "Bridge rewrite", body: "Summary\n\nTest plan: nsh test" });
    },
  });
  const draft = await git.generatePullRequestDraft("/repo", {});
  expect(draft.title).toBe("Bridge rewrite");
  expect(draft.body).toContain("Test plan");
  expect(prompts[0]).toContain("Add bridge");
});

test("createPullRequest reuses an existing pull request", async () => {
  const ghCalls: string[][] = [];
  const git = createGitOperations({
    runGit: fakeGit({}, { args: [] }),
    runGitHubCli: (args) => {
      ghCalls.push(args);
      return Promise.resolve("https://github.com/acme/remodex/pull/12\n");
    },
  });
  const created = await git.createPullRequest("/repo", { title: "T", body: "B" });
  expect(created.alreadyExisted).toBe(true);
  expect(created.url).toBe("https://github.com/acme/remodex/pull/12");
  expect(ghCalls.length).toBe(1);
  expect(ghCalls[0]).toEqual(["pr", "view", "--json", "url"]);
});

test("createPullRequest creates one when none exists", async () => {
  const ghCalls: string[][] = [];
  const git = createGitOperations({
    runGit: fakeGit({}, { args: [] }),
    runGitHubCli: (args) => {
      ghCalls.push(args);
      if (args[0] === "pr" && args[1] === "view") return Promise.reject(new Error("no pull requests found"));
      return Promise.resolve("https://github.com/acme/remodex/pull/13\n");
    },
  });
  const created = await git.createPullRequest("/repo", { title: "Title", body: "Body", baseBranch: "main" });
  expect(created).toEqual({ url: "https://github.com/acme/remodex/pull/13", alreadyExisted: false });
  expect(ghCalls[1]).toEqual(["pr", "create", "--title", "Title", "--body", "Body", "--base", "main"]);
});

test("helpers clip patches, normalise drafts and read pull-request urls", () => {
  const long = "x".repeat(GIT_DRAFT_PATCH_MAX_BYTES + 10);
  const clipped = truncateDraftPatch(long);
  expect(clipped.length < long.length).toBe(true);
  expect(clipped.endsWith("[patch truncated]")).toBe(true);
  expect(truncateDraftPatch("short")).toBe("short");

  expect(normalizeCommitDraft({ subject: "  Subject  " }, "fallback")).toEqual({
    subject: "Subject",
    body: "",
    fullMessage: "Subject",
  });
  expect(normalizeCommitDraft({}, "fallback").subject).toBe("fallback");
  expect(normalizePullRequestDraft({ body: "Body" }, "Fallback title").title).toBe("Fallback title");
  expect(parsePullRequestUrl("see https://github.com/acme/remodex/pull/42 for details")).toBe(
    "https://github.com/acme/remodex/pull/42",
  );
  expect(parsePullRequestUrl("no url here")).toBe(null);
  expect((GIT_LOCAL_METHODS as readonly string[]).includes("git/generateCommitMessage")).toBe(true);
  expect((GIT_LOCAL_METHODS as readonly string[]).includes("git/createPullRequest")).toBe(true);
});

test("stacked actions normalise, reject unknown values and gate dirty trees", async () => {
  const calls: Calls = { args: [] };
  const git = createGitOperations({
    runGit: fakeGit({
      ...statusFixture("main"),
      "commit -m": "[main 1a2b3c4] Thanks\n 1 file changed, 2 insertions(+)\n",
      "diff --stat HEAD": " a.ts | 2 ++\n",
      "push": "Everything up-to-date\n",
    }, calls),
  });
  await expect(git.runStackedAction("/repo", { action: "ship_it" })).rejects.toMatchObject({
    errorCode: "invalid_git_action",
  });
  await expect(git.runStackedAction("/repo", { action: "commit" })).rejects.toMatchObject({
    errorCode: "nothing_to_commit",
  });

  const dirty = createGitOperations({ runGit: fakeGit({ ...statusFixture("main") }, calls) });
  // A dirty tree cannot be pushed without a commit first.
  await expect(dirty.runStackedAction("/repo", { action: "push" })).rejects.toMatchObject({
    errorCode: "dirty_worktree",
  });
});

test("stacked commit+push runs both phases and reports progress", async () => {
  const calls: Calls = { args: [] };
  const progress: { method: string; params: Record<string, unknown> }[] = [];
  let dirty = true;
  const git = createGitOperations({
    runGit: (args, cwd) => {
      calls.args.push(args);
      const key = args.join(" ");
      if (key === "status --porcelain=v1 -b") {
        return Promise.resolve({
          stdout: dirty ? "## main...origin/main\n M src/a.ts\n" : "## main...origin/main\n",
          stderr: "",
        });
      }
      if (key === "status --porcelain") {
        return Promise.resolve({ stdout: dirty ? " M src/a.ts\n" : "", stderr: "" });
      }
      if (key === "rev-parse --is-inside-work-tree") return Promise.resolve({ stdout: "true\n", stderr: "" });
      if (key === "rev-parse --show-toplevel") return Promise.resolve({ stdout: "/repo\n", stderr: "" });
      if (key === "rev-parse --verify HEAD" || key === "rev-parse HEAD") return Promise.resolve({ stdout: "abc\n", stderr: "" });
      if (key.startsWith("diff")) return Promise.resolve({ stdout: "1\t0\tsrc/a.ts\n", stderr: "" });
      if (key === "add -A") {
        dirty = false;
        return Promise.resolve({ stdout: "", stderr: "" });
      }
      if (key.startsWith("commit -m")) {
        return Promise.resolve({ stdout: "[main 1a2b3c4] Ship the bridge\n 1 file changed\n", stderr: "" });
      }
      if (key === "remote") return Promise.resolve({ stdout: "origin\n", stderr: "" });
      if (key === "push") return Promise.resolve({ stdout: "pushed\n", stderr: "" });
      return Promise.resolve({ stdout: "", stderr: "" });
    },
  });
  const result = await git.runStackedAction(
    "/repo",
    { action: "commit_push", commitMessage: "Ship the bridge", progressId: "p-1" },
    { sendNotification: (method, params) => progress.push({ method, params }) },
  );
  expect(result.action).toBe("commit_push");
  expect(result.commit.status).toBe("created");
  expect(result.commit.subject).toBe("Ship the bridge");
  expect(result.push.state).toBe("pushed");
  expect(result.pr.status).toBe("skipped_not_requested");
  expect(progress.map((entry) => `${entry.params.phase}:${entry.params.status}`)).toEqual([
    "commit:started",
    "commit:completed",
    "push:started",
    "push:completed",
  ]);
  expect(progress[0].method).toBe("git/stackedAction/progress");
  expect(progress[0].params.progressId).toBe("p-1");
});

test("feature branches get a timestamped default name", async () => {
  const calls: Calls = { args: [] };
  const git = createGitOperations({
    // Every branch verification fails, exactly like real git for a missing ref.
    runGit: fakeGit({ "rev-parse --verify refs/heads/": new Error("fatal: Needed a single revision") }, calls),
    now: () => Date.UTC(2026, 0, 2, 3, 4, 5),
  });
  const created = await git.createFeatureBranch("/repo", {});
  expect(created.name).toBe("remodex/mobile-pr-20260102030405");
  const requested = await git.createFeatureBranch("/repo", { featureBranchName: "feature/x" });
  expect(requested.name).toBe("feature/x");
  await expect(git.createFeatureBranch("/repo", { featureBranchName: "bad..name" })).rejects.toMatchObject({
    errorCode: "invalid_branch_name",
  });
});
