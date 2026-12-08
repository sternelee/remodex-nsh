// Thread history pagination.
// The runtime pages turns newest-first; the timeline wants them oldest-first,
// and older runtimes cannot page at all, so the caller falls back to one
// `thread/read` with every turn embedded.
import {
  asArray,
  asBoolean,
  asObject,
  asTrimmedString,
  getPath,
  isJsonObject,
  type JsonObject,
  type JsonValue,
} from "../core/json";

/** One page of turns, as the runtime's `thread/turns/list` returns them. */
export const TURN_PAGE_SIZE = 5;
export const OLDER_TURN_PAGE_SIZE = 5;

export interface ThreadTurnsPage {
  /** Newest-first, exactly as the runtime sent them. */
  turns: JsonValue[];
  /** Cursor for the next older page, or null when this is the oldest one. */
  nextCursor: string | null;
  /** The runtime served a JSONL rollout instead of a canonical turn list. */
  provisional: boolean;
}

export function turnsListParams(
  threadId: string,
  options: { limit?: number; cursor?: string | null } = {}
): JsonObject {
  const params: JsonObject = {
    threadId,
    limit: options.limit ?? TURN_PAGE_SIZE,
    sortDirection: "desc",
    itemsView: "full",
  };
  const cursor = options.cursor ?? null;
  if (cursor) params.cursor = cursor;
  return params;
}

/** Reads the cursor out of a turns page, tolerating the shapes runtimes send. */
export function turnsListCursor(reply: JsonValue): string | null {
  const result = asObject(reply) ?? {};
  for (const key of ["nextCursor", "next_cursor", "cursor"]) {
    const value = result[key];
    const direct = asTrimmedString(value);
    if (direct) return direct;
    if (isJsonObject(value)) {
      const inner = asTrimmedString(value.cursor) || asTrimmedString(value.value);
      if (inner) return inner;
    }
  }
  const nested = asObject(result.pagination);
  if (nested) {
    const fromNested = asTrimmedString(nested.nextCursor) || asTrimmedString(nested.next_cursor);
    if (fromNested) return fromNested;
  }
  return null;
}

/** Decodes one `thread/turns/list` reply, throwing the runtime's own wording. */
export function decodeTurnsPage(reply: JsonValue): ThreadTurnsPage {
  const result = asObject(reply);
  if (!result) throw new Error("thread/turns/list response missing payload");
  const arrayOf = (value: JsonValue | undefined): JsonValue[] | null =>
    Array.isArray(value) ? (value as JsonValue[]) : null;
  const turns = arrayOf(result.data) ?? arrayOf(result.items) ?? arrayOf(result.turns);
  if (!turns) throw new Error("thread/turns/list response missing data array");
  return {
    turns,
    nextCursor: turnsListCursor(reply),
    provisional: asBoolean(result.remodexJsonlFallback) === true,
  };
}

/** Newest-first pages are reversed so the timeline can read them in order. */
export function chronologicalTurns(turns: JsonValue[]): JsonValue[] {
  return [...turns].reverse();
}

/** True when the runtime cannot page turns, so the caller must use `thread/read`. */
export function turnPaginationUnsupported(error: unknown): boolean {
  const code = typeof (error as { code?: unknown })?.code === "number" ? (error as { code: number }).code : null;
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const message = raw.toLowerCase();
  const mentionsTurnList =
    message.includes("thread/turns/list") || message.includes("turns/list") || message.includes("turn pagination");
  const mentionsExcludeTurns =
    message.includes("excludeturns") || message.includes("exclude_turns") || message.includes("exclude turns");
  const mentionsMissingMethod =
    message.includes("method not found") || message.includes("unknown method") || message.includes("not implemented");
  if (code === -32601) return mentionsTurnList || mentionsExcludeTurns || message.includes("not found") || message === "";
  const mentionsUnsupported = message.includes("unsupported") || message.includes("not supported");
  const mentionsUnsupportedField =
    message.includes("unknown field") ||
    message.includes("unrecognized field") ||
    message.includes("failed to parse") ||
    message.includes("invalid params");
  if (
    message.includes("missing payload") ||
    message.includes("missing data array") ||
    message.includes("missing turns")
  ) {
    return true;
  }
  return (
    (mentionsMissingMethod && (mentionsTurnList || mentionsExcludeTurns)) ||
    (mentionsTurnList && mentionsUnsupported) ||
    (mentionsExcludeTurns && mentionsUnsupportedField)
  );
}

/**
 * Wraps a single turn list as the `thread/read` shape the thread model already
 * knows how to ingest, so paged and legacy history share one decoder.
 */
export function threadObjectFromTurns(threadId: string, turns: JsonValue[]): JsonObject {
  return { id: threadId, turns };
}

/** Reads `includeTurns: false` metadata out of a `thread/read` reply. */
export function threadMetadataFromRead(reply: JsonValue): JsonObject | null {
  const payload = asObject(reply);
  if (!payload) return null;
  const thread = asObject(payload.thread);
  if (thread) return thread;
  const id = asTrimmedString(getPath(payload, "id"));
  return id ? payload : null;
}
