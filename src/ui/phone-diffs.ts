// Splitting a turn's patch into the files it touches.
//
// A task's diff arrives as one aggregate patch, which on a phone is unreadable:
// the reader wants to see four files changed, then open the one they care about.
// The parse here is deliberately shallow — headers, paths, counts, and where each
// file's hunk begins — because the rendering is the platform's job.

export type PatchFileStatus = "added" | "deleted" | "renamed" | "modified";

export interface PatchFile {
  /** The path after the change; for a deletion, the path that went away. */
  path: string;
  /** The path before a rename, else null. */
  previousPath: string | null;
  status: PatchFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  /** This file's slice of the patch, headers included. */
  body: string;
}

export interface PatchTotals {
  files: number;
  additions: number;
  deletions: number;
}

/** Rendering limits the app uses before a diff is drawn line by line. */
export const PATCH_RENDER_MAX_BYTES = 256_000;
export const PATCH_RENDER_MAX_LINES = 2_000;
export const PATCH_RENDER_MAX_LINE_BYTES = 16_000;

const GIT_HEADER = /^diff --git\s+/;
const OLD_FILE = /^---\s+(.+)$/;
const NEW_FILE = /^\+\+\+\s+(.+)$/;

/** The files inside an aggregate patch, in the order they appear. */
export function parsePatchFiles(patch: string): PatchFile[] {
  if (!patch.trim()) return [];
  const lines = patch.split("\n");
  const sections: { body: string[]; start: number }[] = [];
  let current: string[] | null = null;

  for (const line of lines) {
    if (GIT_HEADER.test(line)) {
      if (current) sections.push({ body: current, start: 0 });
      current = [line];
      continue;
    }
    if (!current) {
      // A bare unified diff has no `diff --git` line. It is one file if it opens
      // with a `---` / `+++` pair, and noise otherwise.
      if (OLD_FILE.test(line)) current = [line];
      else continue;
    }
    current.push(line);
  }
  if (current) sections.push({ body: current, start: 0 });

  return sections.map((section) => describeSection(section.body));
}

/** Counts across every file in the patch. */
export function patchTotals(files: PatchFile[]): PatchTotals {
  return files.reduce<PatchTotals>(
    (totals, file) => ({
      files: totals.files + 1,
      additions: totals.additions + file.additions,
      deletions: totals.deletions + file.deletions,
    }),
    { files: 0, additions: 0, deletions: 0 }
  );
}

/**
 * `4 files · +42 −7`, or the bare path when a single file changed — a summary
 * that stays useful whether it titles a list or one row.
 */
export function patchSummaryLine(files: PatchFile[]): string {
  if (!files.length) return "No changes";
  const totals = patchTotals(files);
  const scope = totals.files === 1 ? files[0]!.path : `${totals.files} files`;
  return `${scope} · +${totals.additions} −${totals.deletions}`;
}

/** Whether the body is small enough to lay out line by line. */
export function canRenderPatch(body: string): boolean {
  if (body.length > PATCH_RENDER_MAX_BYTES) return false;
  const lines = body.split("\n");
  if (lines.length > PATCH_RENDER_MAX_LINES) return false;
  return lines.every((line) => line.length <= PATCH_RENDER_MAX_LINE_BYTES);
}

/** The file with this path, preferring the post-rename spelling. */
export function patchFileByPath(files: PatchFile[], path: string): PatchFile | null {
  return (
    files.find((file) => file.path === path) ??
    files.find((file) => file.previousPath === path) ??
    null
  );
}

function describeSection(body: string[]): PatchFile {
  const additions = body.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length;
  const deletions = body.filter((line) => line.startsWith("-") && !line.startsWith("---")).length;
  const binary = body.some((line) => line.startsWith("Binary files ") || line.startsWith("GIT binary patch"));
  const renameFrom = readHeaderPath(body, "rename from ");
  const renameTo = readHeaderPath(body, "rename to ");

  let path = "";
  let previousPath: string | null = null;
  if (renameFrom && renameTo) {
    previousPath = renameFrom;
    path = renameTo;
  } else {
    path = headerPath(body[0] ?? "") || readUnifiedPath(body) || "unknown";
    if (body.some((line) => line.startsWith("deleted file mode"))) {
      previousPath = null;
    }
  }

  let status: PatchFileStatus = "modified";
  if (body.some((line) => line.startsWith("new file mode"))) status = "added";
  else if (body.some((line) => line.startsWith("deleted file mode"))) status = "deleted";
  else if (renameFrom || renameTo) status = "renamed";

  return { path, previousPath, status, additions, deletions, binary, body: body.join("\n") };
}

/** `diff --git a/src/a.ts b/src/a.ts` → `src/a.ts`. */
function headerPath(header: string): string {
  const match = /^diff --git\s+(.+?)\s+(.+)$/.exec(header);
  if (!match) return "";
  return stripPathPrefix(match[2]!);
}

function readHeaderPath(body: string[], prefix: string): string | null {
  for (const line of body) {
    if (line.startsWith(prefix)) return line.slice(prefix.length).trim() || null;
    if (line.startsWith("@@")) break;
  }
  return null;
}

/** The `+++ b/x` line of a bare unified diff. */
function readUnifiedPath(body: string[]): string {
  for (const line of body) {
    const created = NEW_FILE.exec(line);
    if (created) return cleanDiffPath(created[1]!);
  }
  for (const line of body) {
    const removed = OLD_FILE.exec(line);
    if (removed) return cleanDiffPath(removed[1]!);
  }
  return "";
}

function cleanDiffPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "/dev/null") return "";
  return stripPathPrefix(trimmed);
}

function stripPathPrefix(raw: string): string {
  const unquoted = raw.replace(/^"|"$/g, "");
  if (unquoted.startsWith("a/") || unquoted.startsWith("b/")) return unquoted.slice(2);
  return unquoted;
}
