// Path helpers. The nsh sandbox exposes `fs` but no `path` module, so the
// app carries the small POSIX subset the bridge needs.

/** Collapses `.` segments and `..` pairs in a POSIX path. */
export function normalizePath(input: string): string {
  const absolute = input.startsWith("/");
  const segments: string[] = [];
  for (const segment of input.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!absolute) {
        segments.push("..");
      }
      continue;
    }
    segments.push(segment);
  }
  const joined = segments.join("/");
  if (absolute) return joined.length === 0 ? "/" : `/${joined}`;
  return joined.length === 0 ? "." : joined;
}

export function isAbsolutePath(input: string): boolean {
  return input.startsWith("/");
}

export function joinPath(...parts: string[]): string {
  const kept = parts.filter((part) => part.length > 0);
  if (kept.length === 0) return "";
  return normalizePath(kept.join("/"));
}

/** Resolves `input` against `base` (which must be absolute for a stable result). */
export function resolvePath(base: string, input: string): string {
  if (isAbsolutePath(input)) return normalizePath(input);
  return normalizePath(`${base}/${input}`);
}

export function dirnamePath(input: string): string {
  const normalized = normalizePath(input);
  const index = normalized.lastIndexOf("/");
  if (index < 0) return ".";
  if (index === 0) return "/";
  return normalized.slice(0, index);
}

export function basenamePath(input: string): string {
  const normalized = normalizePath(input);
  const index = normalized.lastIndexOf("/");
  return index < 0 ? normalized : normalized.slice(index + 1);
}

/** The extension including the dot (`".png"`), or `""` when there is none. */
export function extnamePath(input: string): string {
  const name = basenamePath(input);
  const index = name.lastIndexOf(".");
  return index <= 0 ? "" : name.slice(index);
}

/** True when `candidate` is `root` itself or lives under it. */
export function isPathInside(root: string, candidate: string): boolean {
  const normalizedRoot = normalizePath(root);
  const normalizedCandidate = normalizePath(candidate);
  if (normalizedRoot === normalizedCandidate) return true;
  return normalizedCandidate.startsWith(normalizedRoot === "/" ? "/" : `${normalizedRoot}/`);
}

/** Expands a leading `~` using the supplied home directory. */
export function expandHomePath(input: string, homeDir: string | null): string {
  if (!input.startsWith("~")) return input;
  if (homeDir === null) return input;
  return joinPath(homeDir, input.slice(1));
}
