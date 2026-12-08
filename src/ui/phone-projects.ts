// Browsing the Mac's folders from the phone, for picking where a new task starts.
// The bridge answers `project/*` locally; this file turns those replies into the
// small shapes a list can render, and nothing here talks to a Mac by itself.

import { asArray, asObject, asTrimmedString } from "../core/json";

/** One of the folders the Mac offers as a shortcut (Home, Developer, …). */
export interface QuickFolder {
  id: string;
  label: string;
  path: string;
}

/** A folder row: the bridge only lists directories, so no kind is needed. */
export interface FolderEntry {
  name: string;
  path: string;
}

/** One level of the picker: where it is, how to go up, and what is inside. */
export interface FolderListing {
  path: string;
  parentPath: string | null;
  entries: FolderEntry[];
}

/**
 * `project/quickLocations`. The Mac drops shortcuts it cannot see (a missing
 * `~/Developer`), so an empty list is normal on a fresh machine.
 */
export function quickFolders(reply: unknown): QuickFolder[] {
  const root = asObject(reply);
  // Older bridges answer with a bare array instead of `{ locations }`.
  const list: unknown[] = root ? asArray(root.locations) : Array.isArray(reply) ? (reply as unknown[]) : [];
  const folders: QuickFolder[] = [];
  for (const item of list) {
    const record = asObject(item);
    if (!record) continue;
    const path = asTrimmedString(record.path);
    if (!path) continue;
    const label = asTrimmedString(record.label) || path.split("/").pop() || path;
    const id = asTrimmedString(record.id) || path;
    folders.push({ id, label, path });
  }
  return folders;
}

/** `project/listDirectory`: the folders inside `path`, ready to render. */
export function folderListing(reply: unknown): FolderListing | null {
  const record = asObject(reply);
  if (!record) return null;
  const path = asTrimmedString(record.path);
  if (!path) return null;
  const parentPath = asTrimmedString(record.parentPath);
  const entries: FolderEntry[] = [];
  for (const item of asArray(record.entries)) {
    const entry = asObject(item);
    if (!entry) continue;
    const entryPath = asTrimmedString(entry.path);
    if (!entryPath) continue;
    const name = asTrimmedString(entry.name) || entryPath.split("/").pop() || entryPath;
    entries.push({ name, path: entryPath });
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  return { path, parentPath: parentPath || null, entries };
}

/**
 * Replaces the user's home directory with `~`, so a long path still fits a row.
 * The Mac never sends the home directory, so the caller passes what it knows.
 */
export function shortFolderPath(path: string, homeDir?: string | null): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  const home = (homeDir ?? "").trim().replace(/\/+$/, "");
  if (home && (trimmed === home || trimmed.startsWith(`${home}/`))) {
    return `~${trimmed.slice(home.length)}` || "~";
  }
  return trimmed;
}

/**
 * The folders above `path`, so the picker can offer "go up" without asking the
 * Mac: `/Users/me/app` → `[Users, me, app]` under a leading root.
 */
export function folderTrail(path: string): { label: string; path: string }[] {
  const trimmed = path.trim();
  if (!trimmed) return [];
  const parts = trimmed.split("/").filter((part) => part.length > 0);
  const trail: { label: string; path: string }[] = [];
  let running = "";
  for (const part of parts) {
    running = `${running}/${part}`;
    trail.push({ label: part, path: running });
  }
  return trail;
}

/**
 * Filters a listing as the user types. Matching is case-insensitive and
 * substring-based, which is how folder pickers usually behave.
 */
export function matchFolderEntries(entries: FolderEntry[], query: string): FolderEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return entries;
  return entries.filter((entry) => entry.name.toLowerCase().includes(needle));
}

/** The label a picker shows for the folder a new task will start in. */
export function folderChoiceLabel(cwd: string, homeDir?: string | null): string {
  const trimmed = cwd.trim();
  if (!trimmed) return "the Mac's default folder";
  return shortFolderPath(trimmed, homeDir);
}

/** `project/createDirectory` answers with the folder it made. */
export function createdFolderPath(reply: unknown): string | null {
  const record = asObject(reply);
  if (!record) return null;
  return asTrimmedString(record.path) || null;
}
