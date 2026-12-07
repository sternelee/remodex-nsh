// File autocomplete for the composer.
//
// The app-server answers `fuzzyFileSearch` with matches rooted at the task's
// folders; the original app trims the root off each path so the composer can
// insert a short, relative `@path`. This module owns that: decoding the reply,
// ranking what came back, and deciding what a tap inserts.

import type { JsonValue } from "../core/json";
import { asArray, asTrimmedString, isJsonObject } from "../core/json";

export interface PhoneFileMatch {
  /** The folder the match was found under. */
  root: string;
  /** Absolute path as the app-server reported it. */
  absolutePath: string;
  /** `absolutePath` with the root trimmed, e.g. `src/ui/app.ts`. */
  path: string;
  fileName: string;
  score: number;
  /** Character offsets in `path` worth highlighting; empty when unknown. */
  indices: number[];
}

export const FILE_MATCH_LIMIT = 8;

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** A root with trailing slashes gone; `/` stays `/`. */
export function normalizeRoot(root: string): string {
  const trimmed = root.trim();
  if (!trimmed) return "";
  if (trimmed === "/") return "/";
  let next = trimmed;
  while (next.length > 1 && next.endsWith("/")) next = next.slice(0, -1);
  return next;
}

/** Trims the root off an absolute path, exactly like the original resolver. */
export function relativeToRoot(path: string, root: string): string {
  const trimmed = path.trim();
  if (!trimmed) return path;
  const normalized = normalizeRoot(root);
  if (!normalized) return trimmed;
  if (normalized === "/") return trimmed.startsWith("/") ? trimmed.slice(1) : trimmed;
  const prefix = normalized.endsWith("/") ? normalized : `${normalized}/`;
  return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
}

function stringList(value: unknown): number[] {
  return asArray(value)
    .map((entry) => (typeof entry === "number" && Number.isFinite(entry) ? Math.trunc(entry) : -1))
    .filter((entry) => entry >= 0);
}

export function fileMatchFrom(value: JsonValue, fallbackRoot = ""): PhoneFileMatch | null {
  if (!isJsonObject(value)) return null;
  const absolutePath = asTrimmedString(value.path);
  if (!absolutePath) return null;
  const root = asTrimmedString(value.root) || fallbackRoot;
  const path = relativeToRoot(absolutePath, root);
  const fileName = asTrimmedString(value.fileName) || path.split("/").pop() || path;
  return {
    root,
    absolutePath,
    path,
    fileName,
    score: numberOrZero(value.score),
    indices: stringList(value.indices),
  };
}

/**
 * `fuzzyFileSearch` answers `result.files`; a bare array or a `matches` list is
 * also accepted because the app-server has used all three. A reply that names
 * no container at all reads as "nothing found" rather than an error.
 */
export function decodeFileMatches(result: JsonValue | null | undefined, root = ""): PhoneFileMatch[] {
  const candidates = isJsonObject(result)
    ? (asArray(result.files).length ? result.files : (result.matches ?? result.items ?? []))
    : result;
  return asArray(candidates)
    .map((entry) => fileMatchFrom(entry, root))
    .filter((entry): entry is PhoneFileMatch => entry !== null);
}

/** Highest score first, then the shortest path, then alphabetical. */
export function rankFileMatches(matches: PhoneFileMatch[], limit = FILE_MATCH_LIMIT): PhoneFileMatch[] {
  return [...matches]
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      if (left.path.length !== right.path.length) return left.path.length - right.path.length;
      return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
    })
    .slice(0, Math.max(0, limit));
}

/**
 * The query the app-server should see for what has been typed. `@src/ui/a`
 * searches for `src/ui/a`; a bare `@` searches nothing, so the panel stays shut
 * until there is something to match.
 */
export function fileQueryFor(draft: string): string | null {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(draft);
  if (!match) return null;
  const query = (match[1] ?? "").trim();
  return query.length ? query : null;
}

/** Replaces the trailing `@token` with the chosen file. */
export function insertFileMention(draft: string, path: string): string {
  const match = /(?:^|\s)@[^\s@]*$/.exec(draft);
  if (!match) return draft.endsWith(" ") || draft === "" ? `${draft}@${path} ` : `${draft} @${path} `;
  const start = draft.length - match[0].length + (match[0].startsWith(" ") ? 1 : 0);
  return `${draft.slice(0, start)}@${path} `;
}

/** Row label: the file name, with its folder underneath. */
export function fileMatchLabel(match: PhoneFileMatch): string {
  return match.fileName;
}

export function fileMatchDetail(match: PhoneFileMatch): string {
  const folder = match.path.slice(0, Math.max(0, match.path.length - match.fileName.length)).replace(/\/$/, "");
  return folder || ".";
}
