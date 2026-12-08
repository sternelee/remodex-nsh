import { expect, test } from "nsh/test";

import {
  BRANCH_PICKER_LIMIT,
  branchCreateParams,
  branchPickerFrom,
  branchPickerRows,
  branchSwitchParams,
  filterBranches,
} from "../src/ui/phone-branches";

const reply = {
  branches: ["main", "feature/login", "feature/logout", "release/1.2"],
  current: "main",
  default: "main",
  defaultBranch: "main",
  branchesCheckedOutElsewhere: ["feature/logout"],
};

test("a branch reply becomes a picker, and an empty reply becomes nothing", () => {
  const row = branchPickerFrom(reply);
  expect(row?.current).toBe("main");
  expect(row?.defaultBranch).toBe("main");
  expect(row?.branches.length).toBe(4);
  expect(row?.checkedOutElsewhere).toEqual(["feature/logout"]);
  expect(branchPickerFrom({})).toBe(null);
  expect(branchPickerFrom(null)).toBe(null);
});

test("the current branch is never offered as a switch target", () => {
  const row = branchPickerFrom(reply);
  const branches = filterBranches(row!, "");
  expect(branches).toEqual(["feature/login", "feature/logout", "release/1.2"]);
  expect(filterBranches(row!, "LOG")[0]).toBe("feature/login");
  expect(filterBranches(row!, "release").length).toBe(1);
  expect(filterBranches(row!, "", 1)).toEqual(["feature/login"]);
  expect(BRANCH_PICKER_LIMIT).toBe(8);
});

test("the picker marks the current branch and the ones held by another worktree", () => {
  const rows = branchPickerRows(branchPickerFrom(reply)!);
  expect(rows[0]).toEqual({ branch: "main", state: "current" });
  expect(rows.find((row) => row.branch === "feature/logout")?.state).toBe("elsewhere");
  expect(rows.find((row) => row.branch === "feature/login")?.state).toBe("available");
});

test("switching needs a folder and a branch name", () => {
  expect(branchSwitchParams("/repo", " dev ")).toEqual({ cwd: "/repo", branch: "dev" });
  let message = "";
  try {
    branchSwitchParams(null, "dev");
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toBe("Open a task with a project folder before switching branches.");
  try {
    branchSwitchParams("/repo", "  ");
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toBe("Choose a branch to switch to.");
});

test("a new branch starts from the current one unless a base is given", () => {
  expect(branchCreateParams("/repo", "fix/typo")).toEqual({ cwd: "/repo", branch: "fix/typo" });
  expect(branchCreateParams("/repo", "fix/typo", " release ")).toEqual({
    cwd: "/repo",
    branch: "fix/typo",
    baseBranch: "release",
  });
  let message = "";
  try {
    branchCreateParams("", "fix/typo");
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toBe("Open a task with a project folder before creating a branch.");
});
