// Tests for the local git and workspace handlers.

import { test, expect } from "nsh/test";
import {
  createGitOperations,
  computeState,
  parseStatusBranchLine,
  parseStatusFiles,
  parseDiffTotals,
  parseOwnerRepo,
  nonRepositoryStatus,
  GitError,
  GIT_TIMEOUT_MS,
} from "../src/bridge/git";
import {
  createWorkspaceOperations,
  bytesToBase64,
  sniffImageMimeType,
  extensionMimeType,
  countLines,
  isPathInside,
  WorkspaceError,
  MAX_TEXT_FILE_READ_BYTES,
} from "../src/bridge/workspace";

interface FakeResult {
  stdout: string;
  stderr: string;
}

function gitHarness(script: Record<string, FakeResult | Error>) {
  const calls: string[] = [];
  const runGit = (args: string[], cwd: string, options?: { timeoutMs?: number }): Promise<FakeResult> => {
    const key = args.join(" ");
    calls.push(`${cwd}::${key}::${options?.timeoutMs ?? GIT_TIMEOUT_MS}`);
    const entry = script[key];
    if (!entry) return Promise.reject(new Error(`unexpected git call: ${key}`));
    if (entry instanceof Error) return Promise.reject(entry);
    return Promise.resolve(entry);
  };
  return { calls, runGit };
}

const ok = (stdout: string): FakeResult => ({ stdout, stderr: "" });

test("status branch headers parse porcelain counters", () => {
  const header = parseStatusBranchLine("## main...origin/main [ahead 2, behind 1]");
  expect(header.branch).toBe("main");
  expect(header.tracking).toBe("origin/main");
  expect(header.ahead).toBe(2);
  expect(header.behind).toBe(1);
  expect(header.detached).toBe(false);

  const detached = parseStatusBranchLine("## HEAD (no branch)");
  expect(detached.detached).toBe(true);
  expect(detached.branch).toBe(null);

  const unborn = parseStatusBranchLine("## No commits yet on main");
  expect(unborn.branch).toBe("main");
  expect(unborn.tracking).toBe(null);

  const noUpstream = parseStatusBranchLine("## feature/x");
  expect(noUpstream.branch).toBe("feature/x");
  expect(noUpstream.tracking).toBe(null);
});

test("file lists, diff totals and repo states map to phone values", () => {
  const files = parseStatusFiles("## main\n M src/a.ts\n?? new.txt\nA  added.md");
  expect(files.length).toBe(3);
  expect(files[0].status).toBe("M");
  expect(files[0].path).toBe("src/a.ts");
  expect(files[1].path).toBe("new.txt");
  expect(files[2].status).toBe("A");

  const totals = parseDiffTotals("12\t3\tsrc/a.ts\n-\t-\tbin.png\n4\t0\tsrc/b.ts");
  expect(totals.additions).toBe(16);
  expect(totals.deletions).toBe(3);
  expect(totals.binaryFiles).toBe(1);

  expect(computeState(false, 0, 0, false, false)).toBe("up_to_date");
  expect(computeState(true, 0, 2, false, false)).toBe("dirty_and_behind");
  expect(computeState(false, 1, 1, false, false)).toBe("diverged");
  expect(computeState(false, 3, 0, false, false)).toBe("ahead_only");
  expect(computeState(false, 0, 2, false, false)).toBe("behind_only");
  expect(computeState(false, 0, 0, false, true)).toBe("no_upstream");
  expect(computeState(false, 0, 0, true, false)).toBe("detached_head");
  expect(nonRepositoryStatus().state).toBe("not_initialized");
});

test("git status reports dirty repo details and pushability", async () => {
  const harness = gitHarness({
    "rev-parse --is-inside-work-tree": ok("true\n"),
    "status --porcelain=v1 -b": ok("## main...origin/main [ahead 2, behind 1]\n M src/a.ts\n"),
    "rev-parse --show-toplevel": ok("/repo\n"),
    "rev-parse HEAD": ok("abc123\n"),
    "diff --numstat HEAD": ok("5\t2\tsrc/a.ts\n"),
  });
  const git = createGitOperations({ runGit: harness.runGit, isDirectory: () => true });
  const status = await git.status("/repo/sub");
  expect(status.isRepo).toBe(true);
  expect(status.repoRoot).toBe("/repo");
  expect(status.branch).toBe("main");
  expect(status.tracking).toBe("origin/main");
  expect(status.dirty).toBe(true);
  expect(status.ahead).toBe(2);
  expect(status.behind).toBe(1);
  expect(status.state).toBe("dirty_and_behind");
  expect(status.hasHeadCommit).toBe(true);
  expect(status.hasPushRemote).toBe(true);
  expect(status.canPush).toBe(true);
  expect(status.publishedToRemote).toBe(true);
  expect(status.files[0].path).toBe("src/a.ts");
  expect(status.diff.additions).toBe(5);
  expect(harness.calls.some((call) => call.includes("status --porcelain=v1 -b"))).toBe(true);
});

test("git status falls back to a non-repository snapshot", async () => {
  const harness = gitHarness({
    "rev-parse --is-inside-work-tree": new Error("fatal: not a git repository"),
  });
  const git = createGitOperations({ runGit: harness.runGit, isDirectory: () => true });
  const status = await git.status("/plain");
  expect(status.isRepo).toBe(false);
  expect(status.state).toBe("not_initialized");
  expect(status.files.length).toBe(0);
});

test("working directory resolution mirrors the bridge errors", async () => {
  const git = createGitOperations({ runGit: () => Promise.resolve(ok("")), isDirectory: (path) => path === "/exists" });
  try {
    await git.resolveCwd({});
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as GitError).errorCode).toBe("missing_working_directory");
    expect((error as GitError).userMessage).toContain("bound local working directory");
  }
  try {
    await git.resolveCwd({ cwd: "/missing" });
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as GitError).userMessage).toContain("does not exist on this Mac");
  }
  expect(await git.resolveCwd({ cwd: "/exists" })).toBe("/exists");
  expect(await git.resolveCwd({ currentWorkingDirectory: " /exists " })).toBe("/exists");
});

test("commits report hash, branch and summary", async () => {
  const harness = gitHarness({
    "status --porcelain": ok(" M a.ts\n"),
    "add -A": ok(""),
    "commit -m ship it": ok("[main 1a2b3c4] ship it\n 1 file changed, 2 insertions(+)\n"),
  });
  const git = createGitOperations({ runGit: harness.runGit, isDirectory: () => true });
  const result = await git.commit("/repo", { message: "ship it" });
  expect(result.hash).toBe("1a2b3c4");
  expect(result.branch).toBe("main");
  expect(result.summary).toBe("1 file changed");
});

test("committing a clean tree fails with nothing_to_commit", async () => {
  const harness = gitHarness({ "status --porcelain": ok("   \n") });
  const git = createGitOperations({ runGit: harness.runGit, isDirectory: () => true });
  try {
    await git.commit("/repo", {});
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as GitError).errorCode).toBe("nothing_to_commit");
    expect((error as GitError).userMessage).toBe("Nothing to commit.");
  }
});

test("checkout maps git conflicts onto phone error codes", async () => {
  const git = createGitOperations({
    runGit: (args) => {
      if (args.join(" ") === "switch busy") {
        return Promise.reject(new Error("error: Your local changes to the following files would be overwritten by checkout"));
      }
      if (args.join(" ") === "switch dup") {
        return Promise.reject(new Error("fatal: 'dup' is already used by worktree at /tmp/wt"));
      }
      return Promise.resolve(ok(""));
    },
    isDirectory: () => true,
  });
  try {
    await git.checkout("/repo", { branch: "busy" });
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as GitError).errorCode).toBe("checkout_conflict_dirty_tree");
  }
  try {
    await git.checkout("/repo", { branch: "dup" });
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as GitError).errorCode).toBe("checkout_conflict_worktree");
  }
  try {
    await git.checkout("/repo", { branch: "  " });
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as GitError).errorCode).toBe("missing_branch");
  }
});

test("branch creation refuses duplicate local and remote names", async () => {
  const git = createGitOperations({
    runGit: (args) => {
      const key = args.join(" ");
      if (key === "rev-parse --verify refs/heads/main") return Promise.resolve(ok("main\n"));
      if (key === "rev-parse --verify refs/heads/feature") return Promise.reject(new Error("missing"));
      if (key === "rev-parse --verify refs/remotes/origin/feature") return Promise.resolve(ok("feature\n"));
      if (key === "rev-parse --verify refs/heads/new") return Promise.reject(new Error("missing"));
      if (key === "rev-parse --verify refs/remotes/origin/new") return Promise.reject(new Error("missing"));
      return Promise.resolve(ok(""));
    },
    isDirectory: () => true,
  });
  try {
    await git.createBranch("/repo", { name: "main" });
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as GitError).errorCode).toBe("branch_exists");
  }
  try {
    await git.createBranch("/repo", { name: "feature" });
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as GitError).userMessage).toContain("already exists on origin");
  }
  try {
    await git.createBranch("/repo", { name: "-bad" });
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as GitError).errorCode).toBe("invalid_branch_name");
  }
});

test("branch lists and remote urls decode for the sidebar", async () => {
  const harness = gitHarness({
    "branch --no-color": ok("* main\n  feature/x\n  remotes/origin/HEAD -> origin/main\n"),
    "rev-parse --show-toplevel": ok("/repo\n"),
    "symbolic-ref refs/remotes/origin/HEAD": ok("refs/remotes/origin/main\n"),
    "config --get remote.origin.url": ok("git@github.com:acme/app.git\n"),
  });
  const git = createGitOperations({ runGit: harness.runGit, isDirectory: () => true });
  const branches = await git.branches("/repo");
  expect(branches.current).toBe("main");
  expect(branches.branches).toEqual(["feature/x", "main"]);
  expect(branches.default).toBe("main");
  const remote = await git.remoteUrl("/repo");
  expect(remote.url).toBe("git@github.com:acme/app.git");
  expect(remote.ownerRepo).toBe("acme/app");
  expect(parseOwnerRepo("https://github.com/acme/app.git")).toBe("acme/app");
  expect(parseOwnerRepo("nonsense")).toBe(null);
});

test("pull aborts the rebase and reports the conflict", async () => {
  const harness = gitHarness({
    "pull --rebase": new Error("CONFLICT"),
    "rebase --abort": ok(""),
  });
  const git = createGitOperations({ runGit: harness.runGit, isDirectory: () => true });
  try {
    await git.pull("/repo");
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as GitError).errorCode).toBe("pull_conflict");
    expect((error as GitError).userMessage).toBe("Pull failed due to conflicts. Rebase aborted.");
  }
  expect(harness.calls.some((call) => call.includes("rebase --abort"))).toBe(true);
});

interface FakeNode {
  type: "file" | "dir";
  bytes: Uint8Array;
  mtimeMs: number;
}

function fakeFs(nodes: Record<string, FakeNode>) {
  const dirs = new Set<string>();
  for (const path of Object.keys(nodes)) {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      dirs.add(parts.slice(0, index).join("/") || "/");
    }
  }
  return {
    stat: (path: string) => {
      const node = nodes[path];
      if (node) {
        return Promise.resolve({
          size: node.bytes.length,
          mtimeMs: node.mtimeMs,
          isFile: node.type === "file",
          isDirectory: node.type === "dir",
        });
      }
      if (dirs.has(path)) {
        return Promise.resolve({ size: 0, mtimeMs: 0, isFile: false, isDirectory: true });
      }
      return Promise.resolve(null);
    },
    readBytes: (path: string) => Promise.resolve(nodes[path].bytes),
    readHeader: (path: string, length: number) => Promise.resolve(nodes[path].bytes.slice(0, length)),
    realpath: (path: string) => {
      const segments: string[] = [];
      for (const segment of path.split("/")) {
        if (!segment || segment === ".") continue;
        if (segment === "..") segments.pop();
        else segments.push(segment);
      }
      const normalized = `/${segments.join("/")}`;
      if (nodes[normalized] || dirs.has(normalized)) return Promise.resolve(normalized);
      return Promise.resolve(normalized === "/repo" || normalized === "/repo/src" ? normalized : null);
    },
    isDirectory: (path: string) => dirs.has(path) || nodes[path]?.type === "dir",
    resolve: (base: string, target: string) => {
      if (target.startsWith("/")) return target.replace(/\/+/g, "/");
      return `${base.replace(/\/$/, "")}/${target}`.replace(/\/+/g, "/");
    },
    isAbsolute: (path: string) => path.startsWith("/"),
  };
}

function textNode(content: string, mtimeMs = 1_000): FakeNode {
  return { type: "file", bytes: new TextEncoder().encode(content), mtimeMs };
}

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function workspaceHarness(nodes: Record<string, FakeNode>) {
  const fs = fakeFs(nodes);
  const workspace = createWorkspaceOperations({ fs });
  return { workspace, fs };
}

test("workspace readFile returns text with metadata", async () => {
  const { workspace } = workspaceHarness({
    "/repo": { type: "dir", bytes: new Uint8Array(), mtimeMs: 0 },
    "/repo/src/a.ts": textNode("line one\nline two\n"),
    "/repo/big.txt": textNode("x".repeat(MAX_TEXT_FILE_READ_BYTES + 1)),
    "/etc/passwd": textNode("root:x:0:0"),
  });
  const file = await workspace.readFile({ cwd: "/repo", path: "src/a.ts" });
  expect(file.path).toBe("/repo/src/a.ts");
  expect(file.fileName).toBe("a.ts");
  expect(file.content).toBe("line one\nline two\n");
  expect(file.lineCount).toBe(3);
  expect(file.encoding).toBe("utf-8");

  const metadata = await workspace.readFile({ cwd: "/repo", path: "src/a.ts", metadataOnly: true });
  expect(metadata.content).toBe(undefined);
  expect(metadata.byteLength).toBe(18);

  const unchanged = await workspace.readFile({ cwd: "/repo", path: "src/a.ts", knownMtimeMs: 1_000 });
  expect(unchanged.notModified).toBe(true);

  try {
    await workspace.readFile({ cwd: "/repo", path: "big.txt" });
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as WorkspaceError).errorCode).toBe("file_too_large");
  }

  try {
    await workspace.readFile({ cwd: "/repo", path: "../../etc/passwd" });
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as WorkspaceError).errorCode).toBe("file_path_not_allowed");
  }

  try {
    await workspace.readFile({ path: "src/a.ts" });
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as WorkspaceError).errorCode).toBe("missing_working_directory");
  }

  try {
    await workspace.readFile({ cwd: "/repo", path: "src/missing.ts" });
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as WorkspaceError).errorCode).toBe("file_not_found");
  }
});

test("workspace readImage sniffs bytes and base64 encodes", async () => {
  const { workspace } = workspaceHarness({
    "/repo": { type: "dir", bytes: new Uint8Array(), mtimeMs: 0 },
    "/repo/shot.bin": { type: "file", bytes: PNG_BYTES, mtimeMs: 2_000 },
    "/repo/note.txt": textNode("not an image"),
    "/repo/anim.gif": { type: "file", bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), mtimeMs: 5 },
  });
  const image = await workspace.readImage({ cwd: "/repo", path: "shot.bin" });
  expect(image.mimeType).toBe("image/png");
  expect(image.dataByteLength).toBe(PNG_BYTES.length);
  expect(image.dataBase64).toBe(bytesToBase64(PNG_BYTES));

  const metadata = await workspace.readImage({ cwd: "/repo", path: "shot.bin", includeContent: false });
  expect(metadata.dataBase64).toBe(undefined);

  const gif = await workspace.readImage({ cwd: "/repo", path: "anim.gif" });
  expect(gif.mimeType).toBe("image/gif");

  try {
    await workspace.readImage({ cwd: "/repo", path: "note.txt" });
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as WorkspaceError).errorCode).toBe("unsupported_image_type");
  }

  try {
    await workspace.readImage({ cwd: "/repo", path: "../outside.png" });
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as WorkspaceError).errorCode).toBe("image_not_found");
  }

  try {
    await workspace.readImage({ path: "shot.bin" });
    expect("unreachable").toBe("throw");
  } catch (error) {
    expect((error as WorkspaceError).errorCode).toBe("image_not_found");
  }
});

test("base64, line counts and path helpers stay exact", () => {
  expect(bytesToBase64(new Uint8Array([]))).toBe("");
  expect(bytesToBase64(new TextEncoder().encode("f"))).toBe("Zg==");
  expect(bytesToBase64(new TextEncoder().encode("fo"))).toBe("Zm8=");
  expect(bytesToBase64(new TextEncoder().encode("foo"))).toBe("Zm9v");
  expect(bytesToBase64(new TextEncoder().encode("foobar"))).toBe("Zm9vYmFy");
  expect(countLines("")).toBe(0);
  expect(countLines("a")).toBe(1);
  expect(countLines("a\nb\n")).toBe(3);
  expect(isPathInside("/repo/src/a.ts", "/repo")).toBe(true);
  expect(isPathInside("/repo", "/repo")).toBe(true);
  expect(isPathInside("/repository/a.ts", "/repo")).toBe(false);
  expect(extensionMimeType("/x/Shot.JPG")).toBe("image/jpeg");
  expect(extensionMimeType("/x/notes.md")).toBe(null);
  expect(sniffImageMimeType(new TextEncoder().encode("<svg xmlns=\"http://www.w3.org/2000/svg\">"))).toBe("image/svg+xml");
  expect(sniffImageMimeType(new Uint8Array([0xff, 0xd8, 0xff, 0x00]))).toBe("image/jpeg");
  expect(sniffImageMimeType(new Uint8Array([1, 2, 3]))).toBe(null);
});
