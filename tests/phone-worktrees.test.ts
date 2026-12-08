import { expect, test } from "nsh/test";
import {
  canRemoveWorktree,
  normalizeWorktreeBranch,
  worktreeCreatedNotice,
  worktreeLabel,
  worktreePanelHint,
  worktreeRemovedNotice,
  worktreeRows,
  worktreeStatusLine,
} from "../src/ui/phone-worktrees";

test("a worktree list becomes rows named by their folder", () => {
  const rows = worktreeRows({
    worktrees: [
      { path: "/Users/me/.remodex/worktrees/remodex/20240101120000", branch: "feature/x", isClean: true },
      { path: "/Users/me/.remodex/worktrees/remodex/20240101120500", branch: null, isClean: false },
    ],
  });
  expect(rows.length).toBe(2);
  expect(rows[0]?.name).toBe("20240101120000");
  expect(rows[0]?.branch).toBe("feature/x");
  expect(rows[0]?.dirty).toBe(false);
  expect(rows[1]?.branch).toBe(null);
  expect(rows[1]?.dirty).toBe(true);
});

test("a bare array and a missing cleanliness flag are both readable", () => {
  const rows = worktreeRows([{ path: "/tmp/wt-a" }, { branch: "no-path" }]);
  expect(rows.length).toBe(1);
  expect(rows[0]?.name).toBe("wt-a");
  // No flag means the phone cannot tell, so it treats the checkout as dirty.
  expect(rows[0]?.dirty).toBe(true);
});

test("nothing to read stays empty", () => {
  expect(worktreeRows(null).length).toBe(0);
  expect(worktreeRows({ worktrees: "nope" } as never).length).toBe(0);
});

test("labels and status lines say what the row is", () => {
  expect(worktreeLabel({ path: "/tmp/a", name: "a", branch: "main", dirty: false })).toBe("a · main");
  expect(worktreeLabel({ path: "/tmp/a", name: "a", branch: null, dirty: false })).toBe("a");
  expect(worktreeStatusLine({ path: "/tmp/a", name: "a", branch: null, dirty: false })).toBe("Clean");
  expect(worktreeStatusLine({ path: "/tmp/a", name: "a", branch: null, dirty: true })).toBe("Uncommitted changes");
});

test("only a clean checkout can be removed", () => {
  expect(canRemoveWorktree({ path: "/tmp/a", name: "a", branch: null, dirty: false })).toBe(true);
  expect(canRemoveWorktree({ path: "/tmp/a", name: "a", branch: null, dirty: true })).toBe(false);
  expect(canRemoveWorktree({ path: "", name: "", branch: null, dirty: false })).toBe(false);
});

test("branch names are cleaned up and validated", () => {
  expect(normalizeWorktreeBranch("  refs/heads/feature/x  ")).toBe("feature/x");
  expect(normalizeWorktreeBranch("feature/a-b_c.d/e")).toBe("feature/a-b_c.d/e");
  expect(normalizeWorktreeBranch("")).toBe(null);
  expect(normalizeWorktreeBranch("   ")).toBe(null);
  expect(normalizeWorktreeBranch("-oops")).toBe(null);
  expect(normalizeWorktreeBranch("a..b")).toBe(null);
  expect(normalizeWorktreeBranch("feature/")).toBe(null);
  expect(normalizeWorktreeBranch("has space")).toBe(null);
});

test("creation notices distinguish a fresh worktree from one that was there", () => {
  expect(worktreeCreatedNotice({ worktreePath: "/tmp/remodex/20240101120000" })).toBe(
    "Created 20240101120000."
  );
  expect(
    worktreeCreatedNotice({ worktreePath: "/tmp/remodex/20240101120000", alreadyExisted: true })
  ).toBe("20240101120000 already existed — opened it instead.");
  expect(worktreeCreatedNotice({})).toBe("The Mac did not report the new worktree.");
});

test("removal notices mention a dropped branch", () => {
  expect(worktreeRemovedNotice({ worktreePath: "/tmp/remodex/wt-a", removedBranch: false })).toBe("Removed wt-a.");
  expect(worktreeRemovedNotice({ worktreePath: "/tmp/remodex/wt-a", removedBranch: true })).toBe(
    "Removed wt-a and its branch."
  );
  expect(worktreeRemovedNotice(null)).toBe("The Mac did not report which worktree it removed.");
});

test("the panel hint counts checkouts and warns about the dirty ones", () => {
  expect(worktreePanelHint([])).toBe("No managed worktrees for this project.");
  expect(
    worktreePanelHint([{ path: "/tmp/a", name: "a", branch: null, dirty: false }])
  ).toBe("1 managed worktree. Removing one deletes the checkout and its branch.");
  expect(
    worktreePanelHint([
      { path: "/tmp/a", name: "a", branch: null, dirty: false },
      { path: "/tmp/b", name: "b", branch: null, dirty: true },
    ])
  ).toBe("2 managed worktrees. 1 has uncommitted changes, so removal is disabled there.");
});
