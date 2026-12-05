// Folder browsing for the phone's project picker (`project/*` methods).
//
// The phone cannot read the Mac filesystem, so it asks the bridge to list,
// search, validate and create folders. Every path is confined to the allowed
// roots (the home directory plus the configured workspace) and hidden folders
// stay hidden unless the client asks for them.

import { expandHomePath, isAbsolutePath, isPathInside, joinPath, basenamePath, dirnamePath, normalizePath } from "../core/paths";
import { asBoolean, asNumber, asTrimmedString, isJsonObject } from "../core/json";
import type { JsonValue } from "../core/json";

export const DEFAULT_DIRECTORY_LIMIT = 200;
export const DEFAULT_DIRECTORY_SEARCH_LIMIT = 80;
export const DEFAULT_DIRECTORY_SEARCH_MAX_DEPTH = 8;
export const DEFAULT_DIRECTORY_SEARCH_MAX_VISITED = 5_000;
const ALWAYS_HIDDEN_DIRECTORY_NAMES = new Set(["Library"]);
const MAX_DIRECTORY_NAME_LENGTH = 120;

export interface ProjectDirent {
  name: string;
  isDirectory: boolean;
  isSymbolicLink: boolean;
}

export interface ProjectFileSystem {
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<{ isDirectory: boolean } | null>;
  readdir(path: string): Promise<ProjectDirent[]>;
  mkdir(path: string): Promise<void>;
}

export interface ProjectDirectoryEntry {
  name: string;
  path: string;
  isSymlink: boolean;
}

export interface ProjectValidation {
  path: string;
  exists: boolean;
  isDirectory: boolean;
  isAllowed: boolean;
}

export class ProjectError extends Error {
  errorCode: string;

  constructor(errorCode: string, message: string) {
    super(message);
    this.name = "ProjectError";
    this.errorCode = errorCode;
  }
}

function projectError(errorCode: string, message: string): ProjectError {
  return new ProjectError(errorCode, message);
}

function normalizeLimit(value: JsonValue | undefined, fallback: number, max: number): number {
  const numeric = asNumber(value);
  if (numeric === null || numeric <= 0) return fallback;
  return Math.min(Math.floor(numeric), max);
}

function normalizeDepth(value: JsonValue | undefined): number {
  const numeric = asNumber(value);
  if (numeric === null || numeric < 0) return DEFAULT_DIRECTORY_SEARCH_MAX_DEPTH;
  return Math.min(Math.floor(numeric), DEFAULT_DIRECTORY_SEARCH_MAX_DEPTH);
}

function isHiddenDirectoryName(name: string): boolean {
  return name.startsWith(".") || ALWAYS_HIDDEN_DIRECTORY_NAMES.has(name);
}

function searchTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);
}

function matchesTokens(name: string, tokens: string[]): boolean {
  const haystack = name.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export interface ProjectHandlerOptions {
  fs: ProjectFileSystem;
  homeDir: string;
  /** Extra roots the client may browse, e.g. the configured workspace. */
  allowedRoots?: string[];
  codexHome?: string;
  now?: () => number;
}

export interface ProjectOperations {
  quickLocations(): Promise<{ locations: { id: string; label: string; path: string }[] }>;
  projectlessRoots(): Promise<{
    codexHome: string;
    roots: string[];
    documentedThreadsRoot: string;
    desktopDocumentsRoot: string;
  }>;
  listDirectory(params: unknown): Promise<{
    path: string;
    parentPath: string | null;
    entries: ProjectDirectoryEntry[];
  }>;
  searchDirectories(params: unknown): Promise<{ path: string; entries: ProjectDirectoryEntry[] }>;
  validatePath(params: unknown): Promise<ProjectValidation>;
  createDirectory(params: unknown): Promise<{ path: string; parentPath: string; name: string }>;
  /** A chat root with no repository: `~/Documents/Codex/<name>` by default. */
  createRootlessChatRoot(params: unknown): Promise<{ path: string; created: boolean }>;
}

/** Builds the folder operations the bridge exposes to the phone. */
export function createProjectOperations(options: ProjectHandlerOptions): ProjectOperations {
  const homeDir = normalizePath(options.homeDir);
  const roots = [homeDir, ...(options.allowedRoots ?? [])].map((root) => normalizePath(root));
  const codexHome = options.codexHome ?? joinPath(homeDir, ".codex");

  function allowed(path: string): boolean {
    return roots.some((root) => isPathInside(root, path));
  }

  function normalizeCandidatePath(value: JsonValue | undefined): string {
    const raw = asTrimmedString(value);
    if (!raw) throw projectError("missing_path", "A folder path is required.");
    if (raw === "~" || raw.startsWith("~/")) return normalizePath(expandHomePath(raw, homeDir));
    if (!isAbsolutePath(raw)) throw projectError("invalid_path", "Use an absolute folder path.");
    return normalizePath(raw);
  }

  async function validateDirectory(candidatePath: string): Promise<ProjectValidation> {
    const normalized = normalizePath(candidatePath);
    if (!allowed(normalized)) {
      return { path: normalized, exists: false, isDirectory: false, isAllowed: false };
    }
    try {
      const real = await options.fs.realpath(normalized);
      const stats = await options.fs.stat(real);
      if (!stats) {
        return { path: normalized, exists: false, isDirectory: false, isAllowed: allowed(normalized) };
      }
      return {
        path: real,
        exists: true,
        isDirectory: stats.isDirectory,
        isAllowed: allowed(real),
      };
    } catch {
      return { path: normalized, exists: false, isDirectory: false, isAllowed: allowed(normalized) };
    }
  }

  async function requireUsableDirectory(candidatePath: string): Promise<ProjectValidation> {
    const validation = await validateDirectory(candidatePath);
    if (!validation.isAllowed) {
      throw projectError("path_not_allowed", "That folder is outside the allowed local project locations.");
    }
    if (!validation.exists) throw projectError("not_found", "That folder does not exist.");
    if (!validation.isDirectory) throw projectError("not_a_directory", "That path is not a folder.");
    return validation;
  }

  async function entryFor(childPath: string, dirent: ProjectDirent): Promise<ProjectDirectoryEntry | null> {
    if (!dirent.isDirectory && !dirent.isSymbolicLink) return null;
    const validation = await validateDirectory(childPath).catch(() => null);
    if (!validation || !validation.exists || !validation.isDirectory || !validation.isAllowed) return null;
    return {
      name: dirent.name,
      path: validation.path,
      isSymlink: dirent.isSymbolicLink,
    };
  }

  async function readDirectoryEntries(
    directoryPath: string,
    includeHidden: boolean,
    limit: number,
  ): Promise<ProjectDirectoryEntry[]> {
    let dirents: ProjectDirent[];
    try {
      dirents = await options.fs.readdir(directoryPath);
    } catch {
      throw projectError("read_failed", "Unable to read that folder.");
    }
    const entries: ProjectDirectoryEntry[] = [];
    for (const dirent of dirents) {
      if (!includeHidden && isHiddenDirectoryName(dirent.name)) continue;
      const entry = await entryFor(joinPath(directoryPath, dirent.name), dirent);
      if (entry) entries.push(entry);
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
    return entries.slice(0, limit);
  }

  async function searchDirectoryEntries(
    rootPath: string,
    query: string,
    includeHidden: boolean,
    limit: number,
    maxDepth: number,
    maxVisited: number,
  ): Promise<ProjectDirectoryEntry[]> {
    const tokens = searchTokens(query);
    if (tokens.length === 0) return [];
    const queue: { directoryPath: string; depth: number }[] = [{ directoryPath: rootPath, depth: 0 }];
    const visited = new Set([rootPath]);
    const matches: ProjectDirectoryEntry[] = [];
    let visitedCount = 0;

    while (queue.length > 0 && matches.length < limit && visitedCount < maxVisited) {
      const current = queue.shift();
      if (!current) break;
      visitedCount += 1;
      let dirents: ProjectDirent[];
      try {
        dirents = await options.fs.readdir(current.directoryPath);
      } catch {
        continue;
      }
      dirents.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
      for (const dirent of dirents) {
        if (!includeHidden && isHiddenDirectoryName(dirent.name)) continue;
        const entry = await entryFor(joinPath(current.directoryPath, dirent.name), dirent);
        if (!entry) continue;
        if (matchesTokens(entry.name, tokens)) {
          matches.push(entry);
          if (matches.length >= limit) break;
        }
        if (!dirent.isSymbolicLink && current.depth < maxDepth && !visited.has(entry.path)) {
          visited.add(entry.path);
          queue.push({ directoryPath: entry.path, depth: current.depth + 1 });
        }
      }
    }
    return matches;
  }

  function parentPathWithinRoots(childPath: string): string | null {
    const parent = dirnamePath(childPath);
    if (!parent || parent === childPath) return null;
    return allowed(parent) ? parent : null;
  }

  function normalizeNewDirectoryName(rawName: string): string {
    const name = rawName.trim();
    if (!name || name === "." || name === "..") {
      throw projectError("invalid_directory_name", "Use a valid folder name.");
    }
    if (name.includes("/") || name.includes("\\") || name.includes("\0")) {
      throw projectError("invalid_directory_name", "Folder names cannot contain path separators.");
    }
    if (name.length > MAX_DIRECTORY_NAME_LENGTH) {
      throw projectError("invalid_directory_name", "Use a shorter folder name.");
    }
    return name;
  }

  return {
    async quickLocations() {
      const candidates = [
        { id: "home", label: "Home", path: homeDir },
        { id: "developer", label: "Developer", path: joinPath(homeDir, "Developer") },
        { id: "documents", label: "Documents", path: joinPath(homeDir, "Documents") },
        { id: "desktop", label: "Desktop", path: joinPath(homeDir, "Desktop") },
      ];
      const locations: { id: string; label: string; path: string }[] = [];
      for (const candidate of candidates) {
        const validation = await validateDirectory(candidate.path).catch(() => null);
        if (!validation || !validation.exists || !validation.isDirectory || !validation.isAllowed) continue;
        locations.push({ id: candidate.id, label: candidate.label, path: validation.path });
      }
      return { locations };
    },

    async projectlessRoots() {
      const documentedThreadsRoot = joinPath(codexHome, "threads");
      const desktopDocumentsRoot = joinPath(homeDir, "Documents", "Codex");
      return {
        codexHome,
        roots: [documentedThreadsRoot, desktopDocumentsRoot],
        documentedThreadsRoot,
        desktopDocumentsRoot,
      };
    },

    async listDirectory(params) {
      const record = isJsonObject(params as JsonValue) ? (params as Record<string, JsonValue>) : {};
      const requested = asTrimmedString(record.path);
      const directory = await requireUsableDirectory(requested ? normalizeCandidatePath(requested) : homeDir);
      const includeHidden = asBoolean(record.includeHidden) === true;
      const limit = normalizeLimit(record.limit, DEFAULT_DIRECTORY_LIMIT, DEFAULT_DIRECTORY_LIMIT);
      const entries = await readDirectoryEntries(directory.path, includeHidden, limit);
      return {
        path: directory.path,
        parentPath: parentPathWithinRoots(directory.path),
        entries,
      };
    },

    async searchDirectories(params) {
      const record = isJsonObject(params as JsonValue) ? (params as Record<string, JsonValue>) : {};
      const requested = asTrimmedString(record.path);
      const directory = await requireUsableDirectory(requested ? normalizeCandidatePath(requested) : homeDir);
      const query = asTrimmedString(record.query);
      if (!query) return { path: directory.path, entries: [] };
      const includeHidden = asBoolean(record.includeHidden) === true;
      const entries = await searchDirectoryEntries(
        directory.path,
        query,
        includeHidden,
        normalizeLimit(record.limit, DEFAULT_DIRECTORY_SEARCH_LIMIT, DEFAULT_DIRECTORY_SEARCH_LIMIT),
        normalizeDepth(record.maxDepth),
        normalizeLimit(record.maxVisited, DEFAULT_DIRECTORY_SEARCH_MAX_VISITED, DEFAULT_DIRECTORY_SEARCH_MAX_VISITED),
      );
      return { path: directory.path, entries };
    },

    async validatePath(params) {
      const record = isJsonObject(params as JsonValue) ? (params as Record<string, JsonValue>) : {};
      return validateDirectory(normalizeCandidatePath(record.path));
    },

    async createDirectory(params) {
      const record = isJsonObject(params as JsonValue) ? (params as Record<string, JsonValue>) : {};
      const parentRaw = asTrimmedString(record.parentPath) ?? asTrimmedString(record.parent) ?? asTrimmedString(record.path);
      const nameRaw = asTrimmedString(record.name) ?? asTrimmedString(record.folderName) ?? asTrimmedString(record.directoryName);
      if (!parentRaw) throw projectError("missing_parent_path", "A parent folder path is required.");
      if (!nameRaw) throw projectError("missing_directory_name", "A new folder name is required.");
      const parent = await requireUsableDirectory(normalizeCandidatePath(parentRaw));
      const name = normalizeNewDirectoryName(nameRaw);
      const targetPath = joinPath(parent.path, name);
      if (!allowed(targetPath)) {
        throw projectError("path_not_allowed", "That folder is outside the allowed local project locations.");
      }
      const existing = await validateDirectory(targetPath);
      if (existing.exists) throw projectError("directory_exists", "A folder with that name already exists.");
      try {
        await options.fs.mkdir(targetPath);
      } catch {
        throw projectError("create_failed", "Unable to create that folder.");
      }
      const created = await requireUsableDirectory(targetPath);
      return { path: created.path, parentPath: parent.path, name: basenamePath(created.path) };
    },

    /** `project/createRootlessChatRoot`: a chat root outside any git repository. */
    async createRootlessChatRoot(params) {
      const record = isJsonObject(params as JsonValue) ? (params as Record<string, JsonValue>) : {};
      const nameRaw =
        asTrimmedString(record.name) ??
        asTrimmedString(record.chatName) ??
        asTrimmedString(record.title) ??
        `chat-${Math.abs(Math.round(options.now ? options.now() : 0))}`;
      const name = normalizeNewDirectoryName(nameRaw);
      const root = normalizeCandidatePath(joinPath(options.homeDir, ROOTLESS_DEFAULT_ROOT));
      if (!allowed(root)) {
        throw projectError("path_not_allowed", "That folder is outside the allowed local project locations.");
      }
      const existingRoot = await options.fs.stat(root);
      if (!existingRoot?.isDirectory) {
        try {
          await options.fs.mkdir(root);
        } catch {
          throw projectError("create_failed", "Unable to create that folder.");
        }
      }
      const targetPath = joinPath(root, name);
      if (!allowed(targetPath)) {
        throw projectError("path_not_allowed", "That folder is outside the allowed local project locations.");
      }
      const existing = await validateDirectory(targetPath);
      if (existing.exists) return { path: existing.path, created: false };
      try {
        await options.fs.mkdir(targetPath);
      } catch {
        throw projectError("create_failed", "Unable to create that folder.");
      }
      const created = await requireUsableDirectory(targetPath);
      return { path: created.path, created: true };
    },
  };
}

/** `project/*` methods answered locally by the bridge. */
export const PROJECT_ROOTLESS_METHOD = "project/createRootlessChatRoot";
const ROOTLESS_DEFAULT_ROOT = "Documents/Codex";

export const PROJECT_LOCAL_METHODS = [
  "project/quickLocations",
  "project/projectlessRoots",
  "project/listDirectory",
  "project/searchDirectories",
  "project/validatePath",
  "project/createDirectory",
  PROJECT_ROOTLESS_METHOD,
] as const;

export function isProjectLocalMethod(method: string): boolean {
  return (PROJECT_LOCAL_METHODS as readonly string[]).includes(method);
}
