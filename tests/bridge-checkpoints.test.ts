// Checkpoint and revert operations against a scripted git plus an in-memory file store.

import { expect, test } from "nsh/test";
import {
  CHECKPOINT_REFS_PREFIX,
  checkpointRefFor,
  createCheckpointOperations,
  validateCheckpointRef,
  type CheckpointFiles,
  type CheckpointGit,
  type GitCallResult,
} from "../src/bridge/checkpoints";
import {
  analyzeUnifiedPatch,
  createRevertOperations,
  parseApplyConflicts,
  resolveForwardPatchBatch,
} from "../src/bridge/revert";

const REPO = "/repo/app";
const STORE = "/data/checkpoints";
const TEMP = "/data/tmp";

interface FileTree {
  [path: string]: string;
}

function memoryFiles(initial: FileTree = {}): CheckpointFiles & { tree: FileTree } {
  const tree: FileTree = { ...initial };
  const dirs = new Set<string>();
  return {
    tree,
    async read(path) {
      return Object.prototype.hasOwnProperty.call(tree, path) ? tree[path] : null;
    },
    async write(path, text) {
      tree[path] = text;
    },
    async readBytes(path) {
      return Object.prototype.hasOwnProperty.call(tree, path) ? new TextEncoder().encode(tree[path]) : null;
    },
    async writeBytes(path, bytes) {
      tree[path] = new TextDecoder().decode(bytes);
    },
    async mkdir(path) {
      dirs.add(path);
    },
    async copy(from, to) {
      if (Object.prototype.hasOwnProperty.call(tree, from)) tree[to] = tree[from];
    },
    async mkdtemp(prefix) {
      const path = `${prefix}${Math.random().toString(16).slice(2)}`;
      dirs.add(path);
      return path;
    },
    async remove(path) {
      delete tree[path];
    },
    async listFiles(path) {
      return Object.keys(tree).filter((key) => key.startsWith(`${path}/`));
    },
  };
}

interface ScriptedGit extends CheckpointGit {
  calls: string[][];
}

function scriptedGit(handlers: { match: string; run: (args: string[], cwd: string) => GitCallResult }[]): ScriptedGit {
  const calls: string[][] = [];
  const git = (async (args, cwd) => {
    calls.push(args);
    const key = args.join(" ");
    for (const handler of handlers) {
      if (key.startsWith(handler.match)) return handler.run(args, cwd);
    }
    return { code: 0, stdout: "", stderr: "" };
  }) as ScriptedGit;
  git.calls = calls;
  return git;
}

test("checkpoint refs stay inside the remodex namespace", () => {
  const ref = checkpointRefFor({ threadId: "th-1", kind: "turnStart", turnId: "turn-1" });
  expect(ref.startsWith(`${CHECKPOINT_REFS_PREFIX}/`)).toBe(true);
  expect(checkpointRefFor({ threadId: "th-1", kind: "turnEnd", turnId: "turn-1" }).includes("/turn/")).toBe(true);
  expect(
    checkpointRefFor({ threadId: "th-1", kind: "messageStart", messageId: "msg-1" }).includes("/message-start/"),
  ).toBe(true);

  let code = "";
  try {
    validateCheckpointRef("refs/heads/main");
  } catch (error) {
    code = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(code).toBe("invalid_checkpoint_ref");

  let kindCode = "";
  try {
    checkpointRefFor({ threadId: "th-1", kind: "nonsense" });
  } catch (error) {
    kindCode = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(kindCode).toBe("invalid_checkpoint_kind");
});

test("capture stores a commit ref and snapshots untracked files", async () => {
  const git = scriptedGit([
    { match: "rev-parse --verify --quiet HEAD", run: () => ({ code: 0, stdout: "headsha\n", stderr: "" }) },
    { match: "stash create", run: () => ({ code: 0, stdout: "stashsha\n", stderr: "" }) },
    { match: "ls-files --others", run: () => ({ code: 0, stdout: "notes/todo.md\n", stderr: "" }) },
    { match: "update-ref", run: () => ({ code: 0, stdout: "", stderr: "" }) },
  ]);
  const files = memoryFiles({ [`${REPO}/notes/todo.md`]: "- buy milk" });
  const ops = createCheckpointOperations({ git, files, storeRoot: STORE, now: () => 1_700_000_000_000 });

  const result = (await ops.capture(REPO, {
    threadId: "th-1",
    checkpointKind: "turnStart",
    turnId: "turn-1",
  })) as Record<string, unknown>;

  expect(result.commit).toBe("stashsha");
  expect(result.checkpointKind).toBe("turnStart");
  expect(result.turnId).toBe("turn-1");
  const updateRef = git.calls.find((args) => args[0] === "update-ref");
  expect(updateRef![1]).toBe(result.checkpointRef);
  expect(updateRef![2]).toBe("stashsha");

  const metadataPath = Object.keys(files.tree).find((key) => key.endsWith(".json"))!;
  const metadata = JSON.parse(files.tree[metadataPath]) as { untrackedFiles: string[]; commit: string };
  expect(metadata.commit).toBe("stashsha");
  expect(metadata.untrackedFiles).toEqual(["notes/todo.md"]);
  const snapshot = Object.keys(files.tree).find((key) => key.endsWith("notes/todo.md"))!;
  expect(files.tree[snapshot]).toBe("- buy milk");
});

test("capture falls back to HEAD when the tree matches the last commit", async () => {
  const git = scriptedGit([
    { match: "rev-parse --verify --quiet HEAD", run: () => ({ code: 0, stdout: "headsha\n", stderr: "" }) },
    { match: "stash create", run: () => ({ code: 0, stdout: "\n", stderr: "" }) },
    { match: "rev-parse HEAD", run: () => ({ code: 0, stdout: "headsha\n", stderr: "" }) },
  ]);
  const ops = createCheckpointOperations({ git, files: memoryFiles(), storeRoot: STORE });
  const result = (await ops.capture(REPO, { threadId: "th-1", turnId: "turn-1" })) as Record<string, unknown>;
  expect(result.commit).toBe("headsha");
  expect(result.checkpointKind).toBe("turnEnd");
});

test("copy points the target ref at the source commit", async () => {
  const git = scriptedGit([
    {
      match: "rev-parse --verify --quiet refs/remodex/checkpoints",
      run: () => ({ code: 0, stdout: "sourcesha\n", stderr: "" }),
    },
    { match: "update-ref", run: () => ({ code: 0, stdout: "", stderr: "" }) },
  ]);
  const ops = createCheckpointOperations({ git, files: memoryFiles(), storeRoot: STORE });
  const result = (await ops.copy(REPO, {
    sourceCheckpointRef: "refs/remodex/checkpoints/a/turn-start/b",
    threadId: "th-1",
    targetCheckpointKind: "turnStart",
    targetTurnId: "turn-2",
  })) as Record<string, unknown>;
  expect(result.copied).toBe(true);
  expect(result.commit).toBe("sourcesha");
  expect(result.sourceCheckpointRef).toBe("refs/remodex/checkpoints/a/turn-start/b");
});

test("copy reports copied false when the source checkpoint is missing", async () => {
  const git = scriptedGit([
    { match: "rev-parse --verify --quiet", run: () => ({ code: 128, stdout: "", stderr: "missing" }) },
  ]);
  const ops = createCheckpointOperations({ git, files: memoryFiles(), storeRoot: STORE });
  const result = (await ops.copy(REPO, {
    sourceCheckpointRef: "refs/remodex/checkpoints/a/turn-start/b",
    threadId: "th-1",
    targetTurnId: "turn-2",
  })) as Record<string, unknown>;
  expect(result.copied).toBe(false);
  expect(result.commit).toBeUndefined();
});

test("diff runs git against both checkpoint commits", async () => {
  const git = scriptedGit([
    {
      match: "rev-parse --verify --quiet refs/remodex/checkpoints",
      run: (args) => ({ code: 0, stdout: args[3].includes("from") ? "fromsha\n" : "tosha\n", stderr: "" }),
    },
    { match: "diff --patch", run: () => ({ code: 0, stdout: "diff --git a/x b/x\n", stderr: "" }) },
  ]);
  const ops = createCheckpointOperations({ git, files: memoryFiles(), storeRoot: STORE });
  const result = (await ops.diff(REPO, {
    fromCheckpointRef: "refs/remodex/checkpoints/a/turn/from",
    toCheckpointRef: "refs/remodex/checkpoints/a/turn/to",
  })) as Record<string, unknown>;
  expect(result.diff).toBe("diff --git a/x b/x\n");
  const diffCall = git.calls.find((args) => args[0] === "diff")!;
  expect(diffCall.includes("fromsha")).toBe(true);
  expect(diffCall.includes("tosha")).toBe(true);
});

test("restore preview lists changed, staged and untracked files", async () => {
  const git = scriptedGit([
    {
      match: "rev-parse --verify --quiet",
      run: () => ({ code: 0, stdout: "sha1\n", stderr: "" }),
    },
    { match: "diff --name-only --cached", run: () => ({ code: 0, stdout: "staged.ts\n", stderr: "" }) },
    { match: "diff --name-only", run: () => ({ code: 0, stdout: "changed.ts\n", stderr: "" }) },
    { match: "ls-files --others", run: () => ({ code: 0, stdout: "fresh.md\n", stderr: "" }) },
  ]);
  const ops = createCheckpointOperations({ git, files: memoryFiles(), storeRoot: STORE });
  const result = (await ops.restorePreview(REPO, {
    targetCheckpointRef: "refs/remodex/checkpoints/a/turn/x",
  })) as Record<string, unknown>;
  expect(result.canRestore).toBe(true);
  expect(result.commit).toBe("sha1");
  expect(result.affectedFiles).toEqual(["changed.ts", "fresh.md", "staged.ts"]);
  expect(result.stagedFiles).toEqual(["staged.ts"]);
});

test("restore requires explicit confirmation and a matching preview commit", async () => {
  const git = scriptedGit([
    { match: "rev-parse --verify --quiet", run: () => ({ code: 0, stdout: "sha1\n", stderr: "" }) },
    { match: "diff --name-only", run: () => ({ code: 0, stdout: "", stderr: "" }) },
    { match: "ls-files --others", run: () => ({ code: 0, stdout: "", stderr: "" }) },
  ]);
  const ops = createCheckpointOperations({ git, files: memoryFiles(), storeRoot: STORE });

  let confirmCode = "";
  try {
    await ops.restoreApply(REPO, { threadId: "th-1", targetCheckpointRef: "refs/remodex/checkpoints/a/turn/x" });
  } catch (error) {
    confirmCode = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(confirmCode).toBe("restore_confirmation_required");

  let changedCode = "";
  try {
    await ops.restoreApply(REPO, {
      threadId: "th-1",
      targetCheckpointRef: "refs/remodex/checkpoints/a/turn/x",
      confirmDestructiveRestore: true,
      expectedTargetCommit: "othersha",
    });
  } catch (error) {
    changedCode = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(changedCode).toBe("checkpoint_changed");
});

test("restore apply backs up the tree and restores the checkpoint", async () => {
  const git = scriptedGit([
    { match: "rev-parse --verify --quiet HEAD", run: () => ({ code: 0, stdout: "headsha\n", stderr: "" }) },
    { match: "stash create", run: () => ({ code: 0, stdout: "backupsha\n", stderr: "" }) },
    { match: "rev-parse --verify --quiet", run: () => ({ code: 0, stdout: "sha1\n", stderr: "" }) },
    { match: "diff --name-only", run: () => ({ code: 0, stdout: "changed.ts\n", stderr: "" }) },
    { match: "ls-files --others", run: () => ({ code: 0, stdout: "", stderr: "" }) },
  ]);
  const files = memoryFiles();
  const ops = createCheckpointOperations({
    git,
    files,
    storeRoot: STORE,
    now: () => 1_700_000_000_000,
    readStatus: async () => ({ isRepo: true }),
  });
  const result = (await ops.restoreApply(REPO, {
    threadId: "th-1",
    targetCheckpointRef: "refs/remodex/checkpoints/a/turn/x",
    confirmDestructiveRestore: true,
  })) as Record<string, unknown>;
  expect(result.success).toBe(true);
  expect(result.backupCommit).toBe("backupsha");
  expect(result.restoredFiles).toEqual(["changed.ts"]);
  const restore = git.calls.find((args) => args[0] === "restore")!;
  expect(restore).toContain("--source");
  expect(restore).toContain("sha1");
  expect(git.calls.some((args) => args[0] === "clean")).toBe(true);
});

// --- revert ---

const PATCH = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1 +1 @@",
  "-old line",
  "+new line",
  "",
].join("\n");

test("patch analysis accepts a plain text patch", () => {
  const analysis = analyzeUnifiedPatch(PATCH);
  expect(analysis.affectedFiles).toEqual(["src/a.ts"]);
  expect(analysis.unsupportedReasons).toEqual([]);
});

test("patch analysis refuses binary, mode-only and empty patches", () => {
  const binary = analyzeUnifiedPatch(
    ["diff --git a/x.png b/x.png", "Binary files a/x.png and b/x.png differ", ""].join("\n"),
  );
  expect(binary.unsupportedReasons.length > 0).toBe(true);

  const modeOnly = analyzeUnifiedPatch(
    ["diff --git a/s.sh b/s.sh", "old mode 100644", "new mode 100755", ""].join("\n"),
  );
  expect(modeOnly.unsupportedReasons.length > 0).toBe(true);

  const nothing = analyzeUnifiedPatch("   \n");
  expect(nothing.unsupportedReasons).toEqual(["No exact patch was captured."]);
});

test("apply conflicts are grouped per path", () => {
  const conflicts = parseApplyConflicts(
    [
      "error: patch failed: src/a.ts:12",
      "error: src/a.ts: patch does not apply",
      "error: unrelated failure",
    ].join("\n"),
  );
  const paths = conflicts.map((conflict) => conflict.path).sort();
  expect(paths).toEqual(["src/a.ts", "unknown"]);
});

test("patch batches keep ids and reject an empty batch", () => {
  const patches = resolveForwardPatchBatch({
    patches: [{ id: "p1", forwardPatch: PATCH }, "diff --git a/b b/b\n"],
  });
  expect(patches.length).toBe(2);
  expect(patches[0].id).toBe("p1");
  expect(patches[0].forwardPatch.endsWith("\n")).toBe(true);
  expect(patches[1].id).toBe("1");

  let code = "";
  try {
    resolveForwardPatchBatch({ patches: [] });
  } catch (error) {
    code = (error as { errorCode?: string }).errorCode ?? "";
  }
  expect(code).toBe("missing_patch");
});

test("revert preview is blocked by staged changes in the touched files", async () => {
  const git = scriptedGit([
    { match: "diff --name-only --cached", run: () => ({ code: 0, stdout: "src/a.ts\n", stderr: "" }) },
  ]);
  const ops = createRevertOperations({ git, files: memoryFiles(), tempRoot: TEMP });
  const preview = (await ops.revertPatchPreview(REPO, { forwardPatch: PATCH })) as Record<string, unknown>;
  expect(preview.canRevert).toBe(false);
  expect(preview.stagedFiles).toEqual(["src/a.ts"]);
});

test("revert preview falls back to a plain reverse check when the index disagrees", async () => {
  const git = scriptedGit([
    { match: "diff --name-only --cached", run: () => ({ code: 0, stdout: "", stderr: "" }) },
    {
      match: "apply --reverse --check --3way",
      run: () => ({ code: 1, stdout: "", stderr: "error: src/a.ts: does not match index" }),
    },
    { match: "apply --reverse --check", run: () => ({ code: 0, stdout: "", stderr: "" }) },
  ]);
  const ops = createRevertOperations({ git, files: memoryFiles(), tempRoot: TEMP });
  const preview = (await ops.revertPatchPreview(REPO, { forwardPatch: PATCH })) as Record<string, unknown>;
  expect(preview.canRevert).toBe(true);
  expect(git.calls.some((args) => args.includes("--3way"))).toBe(true);
});

test("revert apply reports conflicts when the reverse patch does not land", async () => {
  const git = scriptedGit([
    { match: "diff --name-only --cached", run: () => ({ code: 0, stdout: "", stderr: "" }) },
    { match: "apply --reverse --check", run: () => ({ code: 0, stdout: "", stderr: "" }) },
    {
      match: "apply --reverse ",
      run: () => ({ code: 1, stdout: "", stderr: "error: patch failed: src/a.ts:1" }),
    },
  ]);
  const ops = createRevertOperations({ git, files: memoryFiles(), tempRoot: TEMP });
  const result = (await ops.revertPatchApply(REPO, { forwardPatch: PATCH })) as Record<string, unknown>;
  expect(result.success).toBe(false);
  expect((result.conflicts as { path: string }[])[0].path).toBe("src/a.ts");
});

test("revert apply resets the index for the reverted files", async () => {
  const git = scriptedGit([
    { match: "diff --name-only --cached", run: () => ({ code: 0, stdout: "", stderr: "" }) },
    { match: "apply --reverse --check", run: () => ({ code: 0, stdout: "", stderr: "" }) },
    { match: "apply --reverse", run: () => ({ code: 0, stdout: "", stderr: "" }) },
  ]);
  const ops = createRevertOperations({
    git,
    files: memoryFiles(),
    tempRoot: TEMP,
    readStatus: async () => ({ isRepo: true, dirty: true }),
  });
  const result = (await ops.revertPatchApply(REPO, { forwardPatch: PATCH })) as Record<string, unknown>;
  expect(result.success).toBe(true);
  expect(result.revertedFiles).toEqual(["src/a.ts"]);
  const reset = git.calls.find((args) => args[0] === "reset")!;
  expect(reset).toContain("src/a.ts");
});

test("batch revert previews in a sandbox repo before touching the workspace", async () => {
  const git = scriptedGit([
    { match: "diff --name-only --cached", run: () => ({ code: 0, stdout: "", stderr: "" }) },
    { match: "apply --reverse --check", run: () => ({ code: 0, stdout: "", stderr: "" }) },
    { match: "apply --reverse", run: () => ({ code: 0, stdout: "", stderr: "" }) },
  ]);
  const files = memoryFiles({ [`${REPO}/src/a.ts`]: "new line" });
  const ops = createRevertOperations({ git, files, tempRoot: TEMP });
  const preview = (await ops.revertPatchBatchPreview(REPO, {
    patches: [{ id: "p1", forwardPatch: PATCH }],
  })) as Record<string, unknown>;
  expect(preview.canRevert).toBe(true);
  expect(git.calls.some((args) => args[0] === "init")).toBe(true);
  expect((preview.patchResults as { id: string }[])[0].id).toBe("p1");
  expect(git.calls.some((args) => args[0] === "restore")).toBe(false);
});

test("batch revert apply restores the backup when a later patch fails", async () => {
  const git = scriptedGit([
    { match: "diff --name-only --cached", run: () => ({ code: 0, stdout: "", stderr: "" }) },
    { match: "apply --reverse --check", run: () => ({ code: 0, stdout: "", stderr: "" }) },
    {
      match: "apply --reverse",
      run: (args, cwd) =>
        cwd.startsWith(TEMP)
          ? { code: 0, stdout: "", stderr: "" }
          : { code: 1, stdout: "", stderr: "error: patch failed: src/a.ts:1" },
    },
  ]);
  const files = memoryFiles({ [`${REPO}/src/a.ts`]: "current contents" });
  const ops = createRevertOperations({ git, files, tempRoot: TEMP });
  const result = (await ops.revertPatchBatchApply(REPO, {
    patches: [{ id: "p1", forwardPatch: PATCH }],
  })) as Record<string, unknown>;
  expect(result.success).toBe(false);
  expect(files.tree[`${REPO}/src/a.ts`]).toBe("current contents");
  expect((result.patchResults as { applied: boolean }[])[0].applied).toBe(false);
});
