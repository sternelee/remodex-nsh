// Links that open the app: a task to jump to, or a sign-in call-back.
//
// The shipping iOS app registers one scheme (`phodex`) and routes opens by hand
// (`CodexMobileApp.swift:83`): `phodex://thread/<id>`, `phodex://threads/<id>`
// and a `?threadId=`/`?thread=` query all name a task, and anything under
// `auth/gpt/callback` is the sign-in flow's own link. Anyone can build such a
// link, so a parse here is only a hint: the caller validates the id before use.

import { asTrimmedString } from "../core/json";

/** The app's scheme, the same one `PHODEX_CHATGPT_CALLBACK_SCHEME` names. */
export const APP_URL_SCHEME = "phodex";

const THREAD_ROUTES = ["thread", "threads"];

interface ParsedLink {
  scheme: string;
  host: string;
  path: string;
  query: string;
}

function parseLink(url: string): ParsedLink | null {
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?/i.exec(asTrimmedString(url));
  if (!match) return null;
  return {
    scheme: (match[1] ?? "").toLowerCase(),
    host: (match[2] ?? "").toLowerCase(),
    path: match[3] ?? "",
    query: match[4] ?? "",
  };
}

function queryValue(query: string, names: string[]): string {
  for (const part of query.split("&")) {
    const [rawKey, ...rest] = part.split("=");
    if (!rawKey) continue;
    const key = decodeURIComponent(rawKey).toLowerCase();
    if (!names.includes(key)) continue;
    const value = asTrimmedString(decodeURIComponent(rest.join("=") || ""));
    if (value) return value;
  }
  return "";
}

/**
 * The task a link names, or null. `phodex://thread/<id>` and
 * `phodex://threads/<id>` use the id as the first path segment; a bare
 * `?threadId=` works too, like the Swift router.
 */
export function threadIdFromLink(url: string): string | null {
  const link = parseLink(url);
  if (!link || link.scheme !== APP_URL_SCHEME) return null;
  const segments = link.path
    .split("/")
    .map((segment) => asTrimmedString(decodeURIComponent(segment)))
    .filter((segment) => segment.length > 0);
  // A sign-in call-back is its own route; it must not be read as a task id.
  if (link.host === "auth") return null;
  if (THREAD_ROUTES.includes(link.host)) return segments[0] ?? null;
  if (!link.host && segments.length > 0 && THREAD_ROUTES.includes(segments[0] ?? "")) {
    return segments[1] ?? null;
  }
  const fromQuery = queryValue(link.query, ["threadid", "thread"]);
  return fromQuery || null;
}
