// Local bridge handlers: folder browsing, rollout context usage, wiring.
import { expect, test } from "nsh/test";

import { createProjectOperations, PROJECT_LOCAL_METHODS } from "../src/bridge/project";
import type { ProjectDirent, ProjectFileSystem } from "../src/bridge/project";
import {
  contextUsageFromTokenCountPayload,
  extractContextUsageFromRolloutLine,
  readLatestContextWindowUsage,
} from "../src/bridge/rollout";
import { createProjectHandler, createThreadContextHandler } from "../src/bridge/local-handlers";

interface FakeTree {
  [path: string]: { directories: string[]; files?: string[]; symlinks?: string[] };
}

function fakeFs(tree: FakeTree, options: { realpaths?: Record<string, string> } = {}): ProjectFileSystem {
  return {
    async realpath(path: string) {
      return options.realpaths?.[path] ?? path;
    },
    async stat(path: string) {
      return tree[path] ? { isDirectory: true } : null;
    },
    async readdir(path: string): Promise<ProjectDirent[]> {
      const node = tree[path];
      if (!node) throw new Error(`ENOENT: ${path}`);
      return [
        ...node.directories.map((name) => ({ name, isDirectory: true, isSymbolicLink: false })),
        ...(node.files ?? []).map((name) => ({ name, isDirectory: false, isSymbolicLink: false })),
        ...(node.symlinks ?? []).map((name) => ({ name, isDirectory: false, isSymbolicLink: true })),
      ];
    },
    async mkdir(path: string) {
      if (tree[path]) throw new Error("EEXIST");
      const parent = path.slice(0, path.lastIndexOf("/")) || "/";
      tree[path] = { directories: [] };
      if (tree[parent]) tree[parent].directories.push(path.slice(path.lastIndexOf("/") + 1));
    },
  };
}

function tree(): FakeTree {
  const home = "/Users/dev";
  return {
    "/Users/dev": { directories: ["Developer", "Documents", "Library", ".config"], files: ["notes.txt"] },
    "/Users/dev/Developer": { directories: ["remodex", "zeta-app", "Alpha App"] },
    "/Users/dev/Developer/remodex": { directories: ["src"], files: ["README.md"] },
    "/Users/dev/Developer/remodex/src": { directories: ["bridge"], files: ["index.ts"] },
    "/Users/dev/Developer/remodex/src/bridge": { directories: [] },
    "/Users/dev/Developer/zeta-app": { directories: [] },
    "/Users/dev/Developer/Alpha App": { directories: [] },
    "/Users/dev/Documents": { directories: ["Codex"] },
    "/Users/dev/Documents/Codex": { directories: [] },
    "/Users/dev/Library": { directories: ["Caches"] },
    "/Users/dev/.config": { directories: [] },
  };
}

test("lists visible directories with a parent path", async () => {
  const project = createProjectOperations({ fs: fakeFs(tree()), homeDir: "/Users/dev" });
  const listed = await project.listDirectory({ path: "/Users/dev/Developer" });
  expect(listed.path).toBe("/Users/dev/Developer");
  expect(listed.parentPath).toBe("/Users/dev");
  expect(listed.entries.map((entry) => entry.name)).toEqual(["Alpha App", "remodex", "zeta-app"]);
  // Files are not folders, so they never appear in the picker.
  expect(listed.entries.some((entry) => entry.name === "notes.txt")).toBe(false);
});

test("hides dot folders and Library unless asked", async () => {
  const project = createProjectOperations({ fs: fakeFs(tree()), homeDir: "/Users/dev" });
  const visible = await project.listDirectory({ path: "/Users/dev" });
  expect(visible.entries.map((entry) => entry.name)).toEqual(["Developer", "Documents"]);
  const hidden = await project.listDirectory({ path: "/Users/dev", includeHidden: true });
  expect(hidden.entries.map((entry) => entry.name)).toEqual([".config", "Developer", "Documents", "Library"]);
});

test("refuses folders outside the allowed roots", async () => {
  const project = createProjectOperations({ fs: fakeFs(tree()), homeDir: "/Users/dev" });
  const outside = await project.validatePath({ path: "/etc" });
  expect(outside.isAllowed).toBe(false);
  expect(outside.exists).toBe(false);
  await expect(project.listDirectory({ path: "/etc" })).rejects.toMatchObject({
    errorCode: "path_not_allowed",
  });
});

test("rejects relative paths and missing paths", async () => {
  const project = createProjectOperations({ fs: fakeFs(tree()), homeDir: "/Users/dev" });
  await expect(project.validatePath({ path: "Developer" })).rejects.toMatchObject({ errorCode: "invalid_path" });
  await expect(project.validatePath({})).rejects.toMatchObject({ errorCode: "missing_path" });
});

test("searches directories by every query token", async () => {
  const project = createProjectOperations({ fs: fakeFs(tree()), homeDir: "/Users/dev" });
  const single = await project.searchDirectories({ path: "/Users/dev/Developer", query: "app" });
  expect(single.entries.map((entry) => entry.name)).toEqual(["Alpha App", "zeta-app"]);
  // Matching is per folder name, exactly like the Node bridge.
  const both = await project.searchDirectories({ path: "/Users/dev", query: "remo src" });
  expect(both.entries.length).toBe(0);
  const nested = await project.searchDirectories({ path: "/Users/dev", query: "alpha app" });
  expect(nested.entries.map((entry) => entry.name)).toEqual(["Alpha App"]);
  const empty = await project.searchDirectories({ path: "/Users/dev", query: "   " });
  expect(empty.entries.length).toBe(0);
});

test("creates a folder once and reports duplicates", async () => {
  const fs = fakeFs(tree());
  const project = createProjectOperations({ fs, homeDir: "/Users/dev" });
  const created = await project.createDirectory({ parentPath: "/Users/dev/Developer", name: "new-app" });
  expect(created.name).toBe("new-app");
  expect(created.path).toBe("/Users/dev/Developer/new-app");
  await expect(
    project.createDirectory({ parentPath: "/Users/dev/Developer", name: "new-app" }),
  ).rejects.toMatchObject({ errorCode: "directory_exists" });
  await expect(
    project.createDirectory({ parentPath: "/Users/dev/Developer", name: "../escape" }),
  ).rejects.toMatchObject({ errorCode: "invalid_directory_name" });
});

test("quick locations skip folders that do not exist", async () => {
  const project = createProjectOperations({ fs: fakeFs(tree()), homeDir: "/Users/dev" });
  const quick = await project.quickLocations();
  expect(quick.locations.map((location) => location.id)).toEqual(["home", "developer", "documents"]);
  const roots = await project.projectlessRoots();
  expect(roots.documentedThreadsRoot).toBe("/Users/dev/.codex/threads");
  expect(roots.desktopDocumentsRoot).toBe("/Users/dev/Documents/Codex");
});

test("rollout lines yield the latest context usage", () => {
  const line = JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        model_context_window: 200_000,
        last_token_usage: { total_tokens: 12_345 },
        total_token_usage: { total_tokens: 99_999 },
      },
    },
  });
  expect(extractContextUsageFromRolloutLine(line)).toEqual({ tokensUsed: 12_345, tokenLimit: 200_000 });
  expect(extractContextUsageFromRolloutLine("{not json")).toBe(null);
  expect(extractContextUsageFromRolloutLine(JSON.stringify({ type: "event_msg", payload: { type: "other" } }))).toBe(null);

  const summed = contextUsageFromTokenCountPayload({
    type: "token_count",
    info: {
      model_context_window: "100000",
      total_token_usage: { input_tokens: 700, output_tokens: 300, reasoning_output_tokens: 100 },
    },
  });
  expect(summed).toEqual({ tokensUsed: 1_100, tokenLimit: 100_000 });

  const clamped = contextUsageFromTokenCountPayload({
    type: "token_count",
    info: { model_context_window: 1_000, last_token_usage: { total_tokens: 5_000 } },
  });
  expect(clamped).toEqual({ tokensUsed: 1_000, tokenLimit: 1_000 });
  expect(contextUsageFromTokenCountPayload({ type: "token_count", info: {} })).toBe(null);
});

test("context reads pick the newest rollout for the thread", async () => {
  const usageLine = JSON.stringify({
    type: "event_msg",
    payload: { type: "token_count", info: { model_context_window: 100_000, last_token_usage: { total_tokens: 4_200 } } },
  });
  const older = "/sessions/2026/01/01/rollout-1-thread-a.jsonl";
  const newer = "/sessions/2026/01/02/rollout-2-thread-a.jsonl";
  const other = "/sessions/2026/01/03/rollout-3-thread-b.jsonl";
  const files = [
    { path: older, mtimeMs: 10 },
    { path: newer, mtimeMs: 20 },
    { path: other, mtimeMs: 30 },
  ];
  const read = await readLatestContextWindowUsage({
    threadId: "thread-a",
    sessionsRoot: "/sessions",
    fs: {
      async listRolloutFiles() {
        return files;
      },
      async readTail(path: string, maxBytes: number) {
        expect(maxBytes).toBeGreaterThan(0);
        return new TextEncoder().encode(`${usageLine}\n`);
      },
    },
  });
  expect(read?.rolloutPath).toBe(newer);
  expect(read?.usage).toEqual({ tokensUsed: 4_200, tokenLimit: 100_000 });

  const missing = await readLatestContextWindowUsage({
    threadId: "thread-a",
    sessionsRoot: "/sessions",
    fs: {
      async listRolloutFiles() {
        return files.filter((file) => file.path === other);
      },
      async readTail() {
        return new Uint8Array(0);
      },
    },
  });
  expect(missing).toBe(null);
});

test("project handler answers and skips other methods", async () => {
  const project = createProjectOperations({ fs: fakeFs(tree()), homeDir: "/Users/dev" });
  const handler = createProjectHandler(project);
  const sent: string[] = [];
  const context = {
    send: (text: string) => void sent.push(text),
    forwardToCodex: (_raw: string) => {},
    now: () => 0,
    bridgeVersion: "4.0.0",
    account: { async readStatus() { return null; } },
  };

  expect(handler({ method: "git/status", id: 1, raw: "" }, context)).toBe(false);
  expect(handler({ method: "project/quickLocations", id: 2, raw: "" }, context)).toBe(true);
  expect(handler({ method: "project/validatePath", id: 3, params: { path: "/Users/dev/Developer" }, raw: "" }, context)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const replies = sent.map((raw) => JSON.parse(raw));
  const quickLocations = replies.find((reply) => reply.id === 2);
  const validated = replies.find((reply) => reply.id === 3);
  expect(quickLocations.result.locations.length).toBe(3);
  expect(validated.result.isAllowed).toBe(true);
  expect(validated.result.isDirectory).toBe(true);
  expect((PROJECT_LOCAL_METHODS as readonly string[]).includes("project/listDirectory")).toBe(true);
});

test("thread context handler reports usage and missing ids", async () => {
  const handler = createThreadContextHandler({
    async read(params) {
      expect(params.threadId).toBe("thread-a");
      return { rolloutPath: "/rollout.jsonl", usage: { tokensUsed: 10, tokenLimit: 100 } };
    },
  });
  const sent: string[] = [];
  const context = {
    send: (text: string) => void sent.push(text),
    forwardToCodex: (_raw: string) => {},
    now: () => 0,
    bridgeVersion: "4.0.0",
    account: { async readStatus() { return null; } },
  };
  expect(handler({ method: "thread/read", id: 1, raw: "" }, context)).toBe(false);
  expect(handler({ method: "thread/contextWindow/read", id: 2, params: { threadId: "thread-a" }, raw: "" }, context)).toBe(true);
  expect(handler({ method: "thread/contextWindow/read", id: 3, params: {}, raw: "" }, context)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const replies = sent.map((raw) => JSON.parse(raw));
  expect(replies[0].result).toEqual({
    threadId: "thread-a",
    usage: { tokensUsed: 10, tokenLimit: 100 },
    rolloutPath: "/rollout.jsonl",
  });
  expect(replies[1].error.data.errorCode).toBe("missing_thread_id");
  expect(replies[1].error.code).toBe(-32000);
});
