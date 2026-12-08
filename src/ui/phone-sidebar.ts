// Sidebar grouping, carried over from the iPhone app's
// `Views/Sidebar/SidebarThreadGrouping.swift`. The rules that matter are easy
// to lose in a rewrite, so they live here as pure functions: a pinned task
// pulls its forks along, a managed worktree groups under the checkout it was
// cut from, and a running task outranks a newer idle one.
import { normalizePath } from "../core/paths";
import type { ThreadSummary } from "./state";
import { threadProjectGroupPath } from "./state";

/**
 * Activity flattens every project into one list; Projects keeps the grouped
 * sections the sidebar draws.
 */
export type SidebarTaskViewMode = "activity" | "projects";

/** The project picker and the sidebar scope share these values. */
export type SidebarContentScope = "all" | "projects" | "chats";

export type SidebarGroupKind = "pinned" | "project" | "chat";

/**
 * What the row's badge shows. Mirrors `CodexThreadRunBadgeState`; `null` means
 * the task has no activity worth sorting on.
 */
export type SidebarBadgeState =
  | "running"
  | "waitingOnUser"
  | "ready"
  | "failed"
  | "goalActive"
  | "goalAttention"
  | null;

export interface SidebarThreadGroup {
  id: string;
  label: string;
  kind: SidebarGroupKind;
  /** Newest activity anywhere in the group, used to order sections. */
  sortDate: number;
  projectPath: string | null;
  threads: ThreadSummary[];
}

export interface SidebarProjectChoice {
  id: string;
  label: string;
  projectPath: string;
  sortDate: number;
}

export interface SidebarGroupingOptions {
  /** Ids the user pinned, in the order they pinned them. */
  pinnedThreadIds?: string[];
  scope?: SidebarContentScope;
  /** Host-generated working directories that make a task "projectless". */
  projectlessRootPaths?: string[];
  /** Badge per thread, so running work sorts first. */
  badgeOf?: (threadId: string) => SidebarBadgeState;
}

const DISTANT_PAST = 0;

/** `updatedAt` and then `createdAt`, as the sidebar orders rows. */
export function sidebarThreadDate(thread: ThreadSummary): number {
  return thread.updatedAt ?? DISTANT_PAST;
}

/**
 * Activity view puts waiting and unread work first, then finished work, then
 * running work, then idle. Projects keeps running work at the top instead.
 */
export function sidebarActivityTier(
  badge: SidebarBadgeState,
  viewMode: SidebarTaskViewMode = "projects",
): number {
  if (viewMode === "activity") {
    switch (badge) {
      case "waitingOnUser":
        return 0;
      case "ready":
      case "failed":
        return 1;
      case "running":
        return 2;
      default:
        return 3;
    }
  }
  switch (badge) {
    case "running":
    case "waitingOnUser":
      return 0;
    case "ready":
    case "failed":
      return 1;
    case "goalActive":
    case "goalAttention":
      return 2;
    default:
      return 3;
  }
}

/**
 * Recency alone buries the tasks a user is watching: an orchestrating run can
 * sit idle while the worktrees it spawned keep writing, so the tier sorts
 * before the timestamp.
 */
export function sortThreadsByRecentActivity(
  threads: ThreadSummary[],
  badgeOf?: (threadId: string) => SidebarBadgeState,
  viewMode: SidebarTaskViewMode = "projects",
): ThreadSummary[] {
  const badge = (thread: ThreadSummary) => badgeOf?.(thread.id) ?? null;
  return [...threads].sort((lhs, rhs) => {
    const lhsTier = sidebarActivityTier(badge(lhs), viewMode);
    const rhsTier = sidebarActivityTier(badge(rhs), viewMode);
    if (lhsTier !== rhsTier) return lhsTier - rhsTier;
    const lhsDate = sidebarThreadDate(lhs);
    const rhsDate = sidebarThreadDate(rhs);
    if (lhsDate !== rhsDate) return rhsDate - lhsDate;
    return lhs.id < rhs.id ? -1 : lhs.id > rhs.id ? 1 : 0;
  });
}

/** `2024-05-01`-style folder names that Remodex generates for detached chats. */
function isIsoDateFolderName(value: string): boolean {
  if (value.length !== 10) return false;
  if (value[4] !== "-" || value[7] !== "-") return false;
  for (let index = 0; index < value.length; index += 1) {
    if (index === 4 || index === 7) continue;
    const code = value.charCodeAt(index);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function pathComponents(path: string): string[] {
  return path
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part.length > 0);
}

function projectPathOf(thread: ThreadSummary): string | null {
  const raw = threadProjectGroupPath(thread);
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed ? normalizePath(trimmed) : null;
}

/** True when the path sits under one of the host's projectless roots. */
function isUnderProjectlessRoot(path: string | null, roots: string[]): boolean {
  if (path === null) return false;
  const parts = pathComponents(path);
  if (parts.length === 0) return false;
  for (const root of roots) {
    const normalizedRoot = root.trim();
    if (!normalizedRoot) continue;
    const rootParts = pathComponents(normalizedRoot);
    if (rootParts.length === 0 || parts.length < rootParts.length) continue;
    let matched = true;
    for (let index = 0; index < rootParts.length; index += 1) {
      if (parts[index].toLowerCase() !== rootParts[index].toLowerCase()) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/** `~/Documents/Codex/<yyyy-mm-dd>/<slug>` — a directory Remodex invented. */
function isGeneratedDocumentsCodexPath(path: string): boolean {
  const parts = pathComponents(path);
  for (let index = 0; index + 3 < parts.length; index += 1) {
    if (parts[index] !== "Documents" || parts[index + 1] !== "Codex") continue;
    if (!isIsoDateFolderName(parts[index + 2])) continue;
    if (!parts[index + 3]) continue;
    return true;
  }
  return false;
}

/** `<CODEX_HOME>/threads/<id>` — the rollout directory, not a real project. */
function isCodexHomeThreadsPath(path: string): boolean {
  const parts = pathComponents(path);
  for (let index = 0; index + 2 < parts.length; index += 1) {
    if (parts[index] !== ".codex" || parts[index + 1] !== "threads") continue;
    if (!parts[index + 2]) continue;
    return true;
  }
  return false;
}

/**
 * Projectless chats still receive a generated working directory, so detecting
 * them cannot rely on a missing `cwd`.
 */
export function isRootlessChatThread(
  thread: ThreadSummary,
  projectlessRootPaths: string[] = [],
): boolean {
  const path = projectPathOf(thread);
  if (path === null) return true;
  if (isUnderProjectlessRoot(path, projectlessRootPaths)) return true;
  return isGeneratedDocumentsCodexPath(path) || isCodexHomeThreadsPath(path);
}

/** Splits the list into the side the Projects and Chats scopes each show. */
export function threadsForScope(
  scope: SidebarContentScope,
  threads: ThreadSummary[],
  projectlessRootPaths: string[] = [],
): ThreadSummary[] {
  if (scope === "all") return threads;
  const chats = scope === "chats";
  return threads.filter(
    (thread) => isRootlessChatThread(thread, projectlessRootPaths) === chats,
  );
}

/**
 * Keeps pinned roots and their descendants together so a pinned fork does not
 * jump to another section when its parent is pinned.
 */
export function collectPinnedThreads(
  threads: ThreadSummary[],
  pinnedRootThreadIds: string[],
): ThreadSummary[] {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const childrenByParent = new Map<string, ThreadSummary[]>();
  for (const thread of threads) {
    const parent = thread.parentThreadId ?? null;
    if (!parent) continue;
    const siblings = childrenByParent.get(parent);
    if (siblings) siblings.push(thread);
    else childrenByParent.set(parent, [thread]);
  }
  const pinned: ThreadSummary[] = [];
  const visited = new Set<string>();
  const append = (thread: ThreadSummary) => {
    if (visited.has(thread.id)) return;
    visited.add(thread.id);
    pinned.push(thread);
    for (const child of childrenByParent.get(thread.id) ?? []) append(child);
  };
  for (const rootId of pinnedRootThreadIds) {
    const root = byId.get(rootId);
    if (root) append(root);
  }
  return pinned;
}

function projectLabel(path: string | null): string {
  if (path === null) return "Chats";
  const parts = pathComponents(path);
  return parts.length ? parts[parts.length - 1] : path;
}

function newestDate(threads: ThreadSummary[]): number {
  let newest = DISTANT_PAST;
  for (const thread of threads) {
    const date = sidebarThreadDate(thread);
    if (date > newest) newest = date;
  }
  return newest;
}

function makeProjectGroups(
  threads: ThreadSummary[],
  excluded: Set<string>,
  badgeOf?: (threadId: string) => SidebarBadgeState,
): SidebarThreadGroup[] {
  const byProject = new Map<string, ThreadSummary[]>();
  const pathByKey = new Map<string, string | null>();
  for (const thread of threads) {
    if (excluded.has(thread.id)) continue;
    const path = projectPathOf(thread);
    const key = path ?? "";
    const bucket = byProject.get(key);
    if (bucket) bucket.push(thread);
    else byProject.set(key, [thread]);
    if (path !== null && !pathByKey.has(key)) pathByKey.set(key, path);
  }
  const groups: SidebarThreadGroup[] = [];
  for (const [key, projectThreads] of byProject) {
    const sorted = sortThreadsByRecentActivity(projectThreads, badgeOf);
    const projectPath = pathByKey.get(key) ?? null;
    groups.push({
      id: `project:${key}`,
      label: projectLabel(projectPath),
      kind: "project",
      sortDate: newestDate(projectThreads),
      projectPath,
      threads: sorted,
    });
  }
  return groups.sort((lhs, rhs) => {
    // A project whose task is running outranks a newer idle one: threads are
    // already tier-sorted, so the first row carries the group's urgency.
    const lhsTier = sidebarActivityTier(badgeOf?.(lhs.threads[0]?.id ?? "") ?? null);
    const rhsTier = sidebarActivityTier(badgeOf?.(rhs.threads[0]?.id ?? "") ?? null);
    if (lhsTier !== rhsTier) return lhsTier - rhsTier;
    if (lhs.sortDate !== rhs.sortDate) return rhs.sortDate - lhs.sortDate;
    const byLabel = lhs.label.localeCompare(rhs.label, undefined, { sensitivity: "accent" });
    if (byLabel !== 0) return byLabel;
    return lhs.id < rhs.id ? -1 : lhs.id > rhs.id ? 1 : 0;
  });
}

function makeRootlessChatGroup(
  threads: ThreadSummary[],
  excluded: Set<string>,
  badgeOf?: (threadId: string) => SidebarBadgeState,
): SidebarThreadGroup | null {
  const live = threads.filter((thread) => !excluded.has(thread.id));
  if (live.length === 0) return null;
  return {
    id: "chats:rootless",
    label: "Chats",
    kind: "chat",
    sortDate: newestDate(live),
    projectPath: null,
    threads: sortThreadsByRecentActivity(live, badgeOf),
  };
}

/**
 * The grouped sidebar: a Pinned section when anything is pinned, then project
 * sections, then projectless chats.
 */
export function sidebarThreadGroups(
  threads: ThreadSummary[],
  options: SidebarGroupingOptions = {},
): SidebarThreadGroup[] {
  const scope = options.scope ?? "all";
  const roots = options.projectlessRootPaths ?? [];
  const badgeOf = options.badgeOf;
  const scoped = threadsForScope(scope, threads, roots);
  const pinnedThreads = collectPinnedThreads(scoped, options.pinnedThreadIds ?? []);
  const pinnedIds = new Set(pinnedThreads.map((thread) => thread.id));
  const groups: SidebarThreadGroup[] = [];
  if (pinnedThreads.length > 0) {
    groups.push({
      id: "pinned",
      label: "Pinned",
      kind: "pinned",
      // The pinned section speaks for its first row, exactly like the app.
      sortDate: sidebarThreadDate(pinnedThreads[0]),
      projectPath: null,
      threads: pinnedThreads,
    });
  }
  if (scope === "all" || scope === "projects") {
    groups.push(
      ...makeProjectGroups(threadsForScope("projects", scoped, roots), pinnedIds, badgeOf),
    );
  }
  if (scope === "all" || scope === "chats") {
    // Never let a project task leak into Chats, or the chat scope into Projects.
    const chatGroup = makeRootlessChatGroup(
      threadsForScope("chats", scoped, roots),
      pinnedIds,
      badgeOf,
    );
    if (chatGroup) groups.push(chatGroup);
  }
  return groups;
}

/** Activity flattens every project and rootless chat into one ordered list. */
export function sidebarActivityThreads(
  threads: ThreadSummary[],
  badgeOf?: (threadId: string) => SidebarBadgeState,
): ThreadSummary[] {
  return sortThreadsByRecentActivity(threads, badgeOf, "activity");
}

/** Reuses the sidebar grouping for the New Chat project picker. */
export function sidebarProjectChoices(
  threads: ThreadSummary[],
  projectlessRootPaths: string[] = [],
): SidebarProjectChoice[] {
  const scoped = threadsForScope("projects", threads, projectlessRootPaths);
  return makeProjectGroups(scoped, new Set())
    .filter((group) => group.projectPath !== null)
    .map((group) => ({
      id: group.id,
      label: group.label,
      projectPath: group.projectPath as string,
      sortDate: group.sortDate,
    }));
}

/** Every live task of a project group, for "open the whole project" actions. */
export function sidebarThreadIdsForProject(
  group: SidebarThreadGroup,
  threads: ThreadSummary[],
): string[] {
  if (group.kind !== "project") return [];
  const key = group.id.slice("project:".length);
  return sortThreadsByRecentActivity(
    threads.filter((thread) => (projectPathOf(thread) ?? "") === key),
  ).map((thread) => thread.id);
}

export interface TaskListEmptyState {
  title: string;
  body: string;
}

/**
 * What the task list says when it has nothing to draw. A paired phone with no
 * tasks needs a different sentence from a search that matched nothing, and an
 * unpaired phone needs a different one again.
 */
export function taskListEmptyState(options: {
  hasThreads: boolean;
  query?: string;
  paired: boolean;
}): TaskListEmptyState | null {
  const query = (options.query ?? "").trim();
  if (!options.hasThreads) {
    return options.paired
      ? {
          title: "No tasks yet",
          body: "Start one here with New task, or open Codex on the Mac — tasks appear as soon as the Mac lists them.",
        }
      : {
          title: "Not paired yet",
          body: "Pair with your Mac first; its tasks show up here once the secure link is up.",
        };
  }
  if (query) return { title: "Nothing matches", body: `No task matches "${query}".` };
  return null;
}
