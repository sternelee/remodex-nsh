// Small, dependency-free JSON helpers shared by the bridge runtime and the UI.
//
// Bridge payloads arrive from Codex, the relay and the phone, so every read has
// to tolerate missing/wrongly-typed members without throwing.

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** Parses JSON, returning null instead of throwing. */
export function safeParseJson(text: unknown): JsonValue | null {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return null;
  }
}

/** Parses JSON and keeps only plain objects. */
export function parseJsonObject(text: unknown): JsonObject | null {
  const parsed = safeParseJson(text);
  return isJsonObject(parsed) ? parsed : null;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads a nested member by path, e.g. `getPath(params, "thread", "id")`. */
export function getPath(value: unknown, ...path: string[]): JsonValue | undefined {
  let current: JsonValue | undefined = isJsonObject(value) || Array.isArray(value)
    ? (value as JsonValue)
    : undefined;
  for (const key of path) {
    if (!current || Array.isArray(current) || typeof current !== "object") return undefined;
    current = (current as JsonObject)[key];
  }
  return current;
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function asBoolean(value: unknown): boolean {
  return value === true;
}

export function asArray(value: unknown): JsonValue[] {
  return Array.isArray(value) ? value : [];
}

export function asObject(value: unknown): JsonObject | null {
  return isJsonObject(value) ? value : null;
}

/** Reads the first non-empty string among several candidate keys. */
export function firstString(source: unknown, keys: string[]): string {
  for (const key of keys) {
    const candidate = getPath(source, key);
    const text = asTrimmedString(candidate);
    if (text) return text;
  }
  return "";
}

/** Stable JSON stringify with sorted keys, for cache keys and equality checks. */
export function stableStringify(value: JsonValue | undefined): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const entries = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify((value as JsonObject)[key])}`);
  return `{${entries.join(",")}}`;
}

/** Truncates text to a maximum length, appending an ellipsis. */
export function truncate(text: string, maxLength: number): string {
  if (maxLength <= 0 || text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

/** Collapses whitespace and truncates — used for thread previews. */
export function toPreview(text: string, maxLength = 160): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return truncate(collapsed, maxLength);
}
