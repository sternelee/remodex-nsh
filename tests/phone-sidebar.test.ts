import { describe, expect, test } from "nsh/test";
import {
  collectPinnedThreads,
  isRootlessChatThread,
  sidebarActivityThreads,
  sidebarProjectChoices,
  sidebarThreadGroups,
  sidebarThreadIdsForProject,
  sortThreadsByRecentActivity,
  taskListEmptyState,
  threadsForScope,
  type SidebarBadgeState,
} from "../src/ui/phone-sidebar";
import type { ThreadSummary } from "../src/ui/state";

function thread(
  id: string,
  overrides: Partial<ThreadSummary> = {},
): ThreadSummary {
  return {
    id,
    title: id,
    preview: "",
    cwd: `/Users/me/repo-${id}`,
    updatedAt: 1000,
    updatedLabel: "",
    automationSource: null,
    worktreeOriginPath: null,
    parentThreadId: null,
    runtimeSettings: null,
    ...overrides,
  };
}

describe("sidebar grouping", () => {
  test("a pinned task keeps its forks beside it", () => {
    const threads = [
      thread("root", { updatedAt: 5000 }),
      thread("fork", { parentThreadId: "root", updatedAt: 9000 }),
      thread("grandchild", { parentThreadId: "fork", updatedAt: 100 }),
      thread("other", { updatedAt: 8000 }),
    ];
    const pinned = collectPinnedThreads(threads, ["root"]);
    expect(pinned.map((entry) => entry.id)).toEqual([
      "root",
      "fork",
      "grandchild",
    ]);
    const groups = sidebarThreadGroups(threads, { pinnedThreadIds: ["root"] });
    expect(groups[0].kind).toBe("pinned");
    expect(groups[0].label).toBe("Pinned");
    expect(groups[0].sortDate).toBe(5000);
    // The pinned family is not repeated in its project section.
    const rest = groups.slice(1).flatMap((group) => group.threads.map((entry) => entry.id));
    expect(rest).toEqual(["other"]);
  });

  test("a child is picked up once even when both it and its parent are pinned", () => {
    const threads = [
      thread("root"),
      thread("fork", { parentThreadId: "root" }),
    ];
    const pinned = collectPinnedThreads(threads, ["root", "fork"]);
    expect(pinned.map((entry) => entry.id)).toEqual(["root", "fork"]);
  });

  test("a managed worktree groups under the checkout it was cut from", () => {
    const threads = [
      thread("main", { cwd: "/Users/me/app", updatedAt: 2000 }),
      thread("wt", {
        cwd: "/Users/me/app/.codex/worktrees/20240101",
        worktreeOriginPath: "/Users/me/app",
        updatedAt: 3000,
      }),
      thread("other", { cwd: "/Users/me/other" }),
    ];
    const groups = sidebarThreadGroups(threads);
    const app = groups.find((group) => group.label === "app");
    expect(app !== undefined).toBe(true);
    expect(app!.threads.map((entry) => entry.id)).toEqual(["wt", "main"]);
    expect(groups.some((group) => group.label === "20240101")).toBe(false);
  });

  test("projectless chats are split out of the project sections", () => {
    const threads = [
      thread("project", { cwd: "/Users/me/app" }),
      thread("no-cwd", { cwd: null }),
      thread("generated", { cwd: "/Users/me/Documents/Codex/2024-05-01/fix-login" }),
      thread("rollout", { cwd: "/Users/me/.codex/threads/abc123" }),
      thread("host-root", { cwd: "/Users/me/remodex-chats/one" }),
    ];
    const roots = ["/Users/me/remodex-chats"];
    expect(isRootlessChatThread(threads[0])).toBe(false);
    expect(isRootlessChatThread(threads[1])).toBe(true);
    expect(isRootlessChatThread(threads[2])).toBe(true);
    expect(isRootlessChatThread(threads[3])).toBe(true);
    expect(isRootlessChatThread(threads[4], roots)).toBe(true);
    // A folder that merely looks like a date is still a project.
    expect(isRootlessChatThread(thread("x", { cwd: "/Users/me/Documents/Codex/notes/abc" }))).toBe(false);

    const chats = threadsForScope("chats", threads, roots).map((entry) => entry.id);
    expect(chats).toEqual(["no-cwd", "generated", "rollout", "host-root"]);
    const projects = threadsForScope("projects", threads, roots).map((entry) => entry.id);
    expect(projects).toEqual(["project"]);

    const groups = sidebarThreadGroups(threads, { projectlessRootPaths: roots });
    const chatGroup = groups.find((group) => group.kind === "chat");
    expect(chatGroup !== undefined).toBe(true);
    expect(chatGroup!.label).toBe("Chats");
    expect(chatGroup!.threads.length).toBe(4);
  });

  test("the chats scope hides project sections", () => {
    const threads = [
      thread("project", { cwd: "/Users/me/app" }),
      thread("chat", { cwd: null }),
    ];
    const groups = sidebarThreadGroups(threads, { scope: "chats" });
    expect(groups.length).toBe(1);
    expect(groups[0].kind).toBe("chat");
  });

  test("activity view orders waiting work, then finished work, then running work", () => {
    const badges: Record<string, SidebarBadgeState> = {
      idle: null,
      running: "running",
      ready: "ready",
      waiting: "waitingOnUser",
    };
    const threads = [
      thread("idle", { updatedAt: 9000 }),
      thread("running", { updatedAt: 8000 }),
      thread("ready", { updatedAt: 7000 }),
      thread("waiting", { updatedAt: 6000 }),
    ];
    const badgeOf = (id: string) => badges[id] ?? null;
    expect(sidebarActivityThreads(threads, badgeOf).map((entry) => entry.id)).toEqual([
      "waiting",
      "ready",
      "running",
      "idle",
    ]);
    // Projects keeps running work at the top instead.
    expect(
      sortThreadsByRecentActivity(threads, badgeOf).map((entry) => entry.id),
    ).toEqual(["running", "waiting", "ready", "idle"]);
  });

  test("project sections put a running task's project first, then the newest", () => {
    const threads = [
      thread("a", { cwd: "/Users/me/alpha", updatedAt: 1000 }),
      thread("b", { cwd: "/Users/me/beta", updatedAt: 5000 }),
      thread("c", { cwd: "/Users/me/gamma", updatedAt: 3000 }),
    ];
    const badgeOf = (id: string) => (id === "a" ? ("running" as SidebarBadgeState) : null);
    const groups = sidebarThreadGroups(threads, { badgeOf });
    expect(groups.map((group) => group.label)).toEqual(["alpha", "beta", "gamma"]);
    // Without a badge the newest project leads.
    const plain = sidebarThreadGroups(threads);
    expect(plain.map((group) => group.label)).toEqual(["beta", "gamma", "alpha"]);
  });

  test("the project picker never offers a rootless chat", () => {
    const choices = sidebarProjectChoices([
      thread("a", { cwd: "/Users/me/alpha", updatedAt: 2000 }),
      thread("chat", { cwd: null }),
      thread("wt", {
        cwd: "/Users/me/alpha/.codex/worktrees/1",
        worktreeOriginPath: "/Users/me/alpha",
      }),
    ]);
    expect(choices.map((choice) => choice.label)).toEqual(["alpha"]);
    expect(choices[0].projectPath).toBe("/Users/me/alpha");
    expect(choices[0].id).toBe("project:/Users/me/alpha");
  });

  test("a project group lists every live task even when the section is filtered", () => {
    const threads = [
      thread("a", { cwd: "/Users/me/alpha", updatedAt: 1000 }),
      thread("b", { cwd: "/Users/me/alpha", updatedAt: 4000 }),
    ];
    const [group] = sidebarThreadGroups(threads);
    expect(sidebarThreadIdsForProject(group, threads)).toEqual(["b", "a"]);
    const chatGroup = { ...group, kind: "chat" as const, id: "chats:rootless" };
    expect(sidebarThreadIdsForProject(chatGroup, threads)).toEqual([]);
  });
});

test("the empty task list explains itself by state", () => {
  expect(taskListEmptyState({ hasThreads: false, paired: true })?.title).toBe("No tasks yet");
  expect(taskListEmptyState({ hasThreads: false, paired: false })?.title).toBe("Not paired yet");
  // A search that matched nothing says so instead of claiming there are no tasks.
  const miss = taskListEmptyState({ hasThreads: true, paired: true, query: "  flaky  " });
  expect(miss?.title).toBe("Nothing matches");
  expect(miss?.body).toBe('No task matches "flaky".');
  expect(taskListEmptyState({ hasThreads: true, paired: true })).toBe(null);
  expect(taskListEmptyState({ hasThreads: true, paired: true, query: "   " })).toBe(null);
});
