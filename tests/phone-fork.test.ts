import { expect, test } from "nsh/test";

import {
  FORK_DESTINATIONS,
  forkBranchName,
  forkDestinationTitle,
  forkProjectPath,
  forkWorktreeParams,
} from "../src/ui/phone-fork";

test("the two fork destinations carry the original's wording", () => {
  expect(FORK_DESTINATIONS.map((option) => option.title)).toEqual([
    "Fork into local",
    "Fork into new worktree",
  ]);
  expect(FORK_DESTINATIONS[0].subtitle).toBe("Continue in a new local thread");
  expect(FORK_DESTINATIONS[1].subtitle).toBe("Continue in a new worktree");
  expect(forkDestinationTitle("newWorktree")).toBe("Fork into new worktree");
});

test("a fork branch name is a branch git will accept", () => {
  expect(forkBranchName({ id: "thread_1", title: "Release notes!" })).toBe("fork/release-notes");
  expect(forkBranchName({ id: "thread_1", title: "  " })).toBe("fork/thread1");
  // Long titles are cut on a word boundary rather than mid-slug.
  expect(forkBranchName({ id: "t", title: "A ".repeat(40) }).length).toBeLessThan(50);
});

test("worktree params need a project and a branch", () => {
  expect(forkWorktreeParams("/repo", " fork/x ", " main ")).toEqual({
    cwd: "/repo",
    branchName: "fork/x",
    baseRef: "main",
  });
  expect(forkWorktreeParams("/repo", "fork/x")).toEqual({ cwd: "/repo", branchName: "fork/x" });

  let message = "";
  try {
    forkWorktreeParams("   ", "fork/x");
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toBe("This task has no project folder to fork from.");
});

test("a nameless branch never reaches git", () => {
  let message = "";
  try {
    forkWorktreeParams("/repo", "  ");
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toBe("Name the branch to create before forking.");
});

test("only a real worktree path counts as a move", () => {
  expect(forkProjectPath(" /tmp/wt/fork ")).toBe("/tmp/wt/fork");
  expect(forkProjectPath("")).toBe(null);
  expect(forkProjectPath(null)).toBe(null);
});
