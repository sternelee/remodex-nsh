// Worktree surface: managed checkouts the phone can create, list and remove.

import { expect, test } from "nsh/test";
import { createGitHandler } from "../src/bridge/local-handlers";
import { createGitOperations, type GitRunner } from "../src/bridge/git";

const HOME = "/home/dev";
const REPO = "/repo/app";

interface FakeGit {
  runner: GitRunner;
  calls: string[][];
}

function fakeGit(overrides: Record<string, string | "throw"> = {}): FakeGit {
  const calls: string[][] = [];
  const runner: GitRunner = async (args) => {
    calls.push(args);
    const key = args.join(" ");
    for (const [pattern, value] of Object.entries(overrides)) {
      if (key.startsWith(pattern)) {
        if (value === "throw") throw new Error(`git ${key} failed`);
        return { stdout: value, stderr: "" };
      }
    }
    switch (args[0]) {
      case "rev-parse":
        if (args[1] === "--is-inside-work-tree") return { stdout: "true\n", stderr: "" };
        if (args[1] === "--show-toplevel") return { stdout: `${REPO}\n`, stderr: "" };
        if (args[1] === "--abbrev-ref") return { stdout: "main\n", stderr: "" };
        if (args[1] === "--verify") throw new Error("branch does not exist");
        throw new Error("unknown rev");
      case "worktree":
        if (args[1] === "list") {
          return {
            stdout: [
              `worktree ${REPO}`,
              "HEAD abc123",
              "branch refs/heads/main",
              "",
              `worktree ${HOME}/.remodex/worktrees/app/20260101120000`,
              "HEAD def456",
              "detached",
              "",
              `worktree ${HOME}/.remodex/worktrees/app/20260102120000`,
              "HEAD aaa999",
              "branch refs/heads/feature/x",
              "",
              "worktree /tmp/other",
              "HEAD bbb888",
              "branch refs/heads/loose",
              "",
            ].join("\n"),
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      case "status":
        if (key.includes(`--porcelain`) && key.includes("add")) return { stdout: "", stderr: "" };
        return { stdout: " M src/a.ts\n", stderr: "" };
      case "branch":
        return { stdout: "", stderr: "" };
      default:
        return { stdout: "", stderr: "" };
    }
  };
  return { runner, calls };
}

function operations(git: FakeGit, overrides: Record<string, string | "throw"> = {}) {
  return createGitOperations({
    runGit: async (args, cwd, opts) => {
      const key = args.join(" ");
      for (const [pattern, value] of Object.entries(overrides)) {
        if (key.startsWith(pattern)) {
          if (value === "throw") throw new Error(`git ${key} failed`);
          return { stdout: value, stderr: "" };
        }
      }
      return git.runner(args, cwd, opts);
    },
    isDirectory: (path) => path === REPO,
    homeDir: HOME,
  });
}

test("createWorktree adds a branch at a managed path", async () => {
  const git = fakeGit();
  const ops = operations(git);
  const result = await ops.createWorktree(REPO, { name: "feature/nice", baseRef: "main" });
  expect(result.branch).toBe("feature/nice");
  expect(result.alreadyExisted).toBe(false);
  expect(result.worktreePath).toBe(`${HOME}/.remodex/worktrees/app/feature-nice`);
  const add = git.calls.find((args) => args[0] === "worktree" && args[1] === "add");
  expect(add).toBeTruthy();
  expect(add![2]).toBe("-b");
  expect(add![3]).toBe("feature/nice");
  expect(add![5]).toBe("main");
});

test("createWorktree rejects missing and invalid branch names", async () => {
  const ops = operations(fakeGit());
  let missing = "";
  try {
    await ops.createWorktree(REPO, {});
  } catch (error) {
    missing = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(missing).toBe("missing_branch_name");
  let invalid = "";
  try {
    await ops.createWorktree(REPO, { name: "bad..name" });
  } catch (error) {
    invalid = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(invalid).toBe("invalid_branch_name");
});

test("createWorktree reports a branch that is already open elsewhere", async () => {
  const ops = operations(fakeGit());
  const result = await ops.createWorktree(REPO, { name: "feature/x" });
  expect(result.alreadyExisted).toBe(true);
  expect(result.worktreePath).toBe(`${HOME}/.remodex/worktrees/app/20260102120000`);
});

test("createWorktree refuses an existing local branch", async () => {
  const ops = operations(fakeGit(), { "rev-parse --verify refs/heads/taken": "abc\n" });
  let code = "";
  try {
    await ops.createWorktree(REPO, { name: "taken" });
  } catch (error) {
    code = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(code).toBe("branch_exists");
});

test("createManagedWorktree checks out detached under the managed root", async () => {
  const git = fakeGit();
  const ops = operations(git);
  const result = await ops.createManagedWorktree(REPO, {});
  expect(result.headMode).toBe("detached");
  expect(result.baseBranch).toBe("main");
  expect(result.transferredChanges).toBe(0);
  expect(result.worktreePath.startsWith(`${HOME}/.remodex/worktrees/app/`)).toBe(true);
  const add = git.calls.find((args) => args[0] === "worktree" && args[1] === "add");
  expect(add![2]).toBe("--detach");
});

test("listManagedWorktrees keeps only managed checkouts and reports cleanliness", async () => {
  const ops = operations(fakeGit());
  const listed = await ops.listManagedWorktrees(REPO);
  expect(listed.worktrees.length).toBe(2);
  expect(listed.worktrees[0].branch).toBe("");
  expect(listed.worktrees[0].isClean).toBe(false);
  expect(listed.worktrees[1].branch).toBe("feature/x");
});

test("removeWorktree refuses the main checkout and unmanaged paths", async () => {
  const ops = operations(fakeGit());
  const codes: string[] = [];
  for (const path of [REPO, "/tmp/other", ""]) {
    try {
      await ops.removeWorktree(REPO, { path });
    } catch (error) {
      codes.push((error as { errorCode?: string }).errorCode ?? "");
    }
  }
  expect(codes).toEqual(["cannot_remove_local_checkout", "unmanaged_worktree", "missing_worktree_path"]);
});

test("removeWorktreeSafely refuses a dirty worktree but removeWorktree forces it", async () => {
  const git = fakeGit();
  const ops = operations(git, { "rev-parse --verify refs/heads/feature/x": "abc123\n" });
  const target = `${HOME}/.remodex/worktrees/app/20260102120000`;
  let dirty = "";
  try {
    await ops.removeWorktreeSafely(REPO, { path: target, branch: "feature/x" });
  } catch (error) {
    dirty = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(dirty).toBe("worktree_dirty");

  const removed = await ops.removeWorktree(REPO, { path: target, branch: "feature/x" });
  expect(removed.success).toBe(true);
  expect(removed.removedBranch).toBe(true);
  const remove = git.calls.find((args) => args[0] === "worktree" && args[1] === "remove");
  expect(remove).toContain("--force");
});

test("the git handler answers worktree methods locally", async () => {
  const git = fakeGit();
  const ops = operations(git);
  const handler = createGitHandler(ops);
  const replies: string[] = [];
  const handled = handler(
    { raw: "", text: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "git/listManagedWorktrees", params: { cwd: REPO } }), message: {}, id: 7, method: "git/listManagedWorktrees", params: { cwd: REPO } } as never,
    {
      send: (text: string) => {
        replies.push(text);
      },
      track: () => undefined,
      forwardToCodex: () => undefined,
      now: () => Date.now(),
      bridgeVersion: "4.0.0",
      account: { readStatus: async () => null },
    } as never,
  );
  expect(handled).toBe(true);
  for (let attempt = 0; attempt < 40 && replies.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const reply = JSON.parse(replies[0]) as { id: number; result: { worktrees: unknown[] }; error?: unknown };
  expect(JSON.stringify(reply.error ?? null)).toBe("null");
  expect(reply.id).toBe(7);
  expect(reply.result.worktrees.length).toBe(2);
});
