// Relay frame budgets and history compaction.
// Mirrors phodex-bridge/src/bridge.js: flat JSON-RPC answers travel over the
// relay websocket, so oversized thread payloads are trimmed to the newest turns
// with a synthetic "compacted" marker instead of killing the phone's socket.

export const RELAY_THREAD_PAYLOAD_SOFT_LIMIT_BYTES = 4 * 1024 * 1024;
export const RELAY_HISTORY_TEXT_TAIL_LIMIT_CHARS = 24_000;
export const RELAY_HISTORY_RECENT_TURN_TARGET = 16;
export const RELAY_HISTORY_IMAGE_REFERENCE_URL = "remodex://history-image-elided";
export const MAX_ENDPOINT_REPLY_PLAINTEXT_BYTES = 11 * 1024 * 1024;
export const THREAD_LIST_DEFAULT_LIMIT = 100;

const HISTORY_TEXT_KEYS = ["text", "message", "summary", "output", "outputText", "output_text"] as const;

interface AnyRecord {
  [key: string]: unknown;
}

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function utf8ByteLength(value: string): number {
  return utf8Bytes(value).length;
}

function utf8Bytes(value: string): Uint8Array {
  const encoded = new Uint8Array(value.length * 3);
  let length = 0;
  for (let i = 0; i < value.length; i += 1) {
    let code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const low = value.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (code < 0x80) {
      encoded[length] = code;
    } else if (code < 0x800) {
      encoded[length] = 0xc0 | (code >> 6);
      encoded[length + 1] = 0x80 | (code & 0x3f);
      length += 1;
    } else if (code < 0x10000) {
      encoded[length] = 0xe0 | (code >> 12);
      encoded[length + 1] = 0x80 | ((code >> 6) & 0x3f);
      encoded[length + 2] = 0x80 | (code & 0x3f);
      length += 2;
    } else {
      encoded[length] = 0xf0 | (code >> 18);
      encoded[length + 1] = 0x80 | ((code >> 12) & 0x3f);
      encoded[length + 2] = 0x80 | ((code >> 6) & 0x3f);
      encoded[length + 3] = 0x80 | (code & 0x3f);
      length += 3;
    }
    length += 1;
  }
  return encoded.slice(0, length);
}

/** Keeps the tail of long history text, matching the bridge's `…\n<tail>` shape. */
export function truncateRelayTextTail(value: unknown, maxChars: number): unknown {
  if (typeof value !== "string" || maxChars <= 0 || value.length <= maxChars) {
    return value;
  }
  const tail = value.slice(-maxChars).trimStart();
  return `…\n${tail}`;
}

export function truncateHistoryItemTextForRelay(item: unknown, maxChars: number): unknown {
  if (!isRecord(item)) return item;
  let working: AnyRecord = item;
  let changed = false;
  for (const key of HISTORY_TEXT_KEYS) {
    const value = item[key];
    if (typeof value === "string" && value.length > maxChars) {
      working = { ...working, [key]: truncateRelayTextTail(value, maxChars) };
      changed = true;
    }
  }
  if (Array.isArray(item.content)) {
    let contentChanged = false;
    const content = item.content.map((entry) => {
      const next = truncateHistoryItemTextForRelay(entry, maxChars);
      if (next !== entry) contentChanged = true;
      return next;
    });
    if (contentChanged) {
      working = { ...working, content };
      changed = true;
    }
  }
  return changed ? { ...working, relayTextTailTruncated: true } : item;
}

function scalarHistoryMetadata(value: unknown): string | number | undefined {
  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

function firstRelayTextTail(value: unknown, maxChars: number): string {
  if (!isRecord(value)) return "";
  for (const key of HISTORY_TEXT_KEYS) {
    const entry = value[key];
    if (typeof entry === "string" && entry.trim()) {
      const truncated = truncateRelayTextTail(entry, maxChars);
      return typeof truncated === "string" ? truncated : entry;
    }
  }
  if (Array.isArray(value.content)) {
    for (const entry of value.content) {
      const tail = firstRelayTextTail(entry, maxChars);
      if (tail) return tail;
    }
  }
  return "";
}

/** Last-resort shrink: keep identities/timestamps, replace bulky bodies with a text tail. */
export function compactHistoryItemForRelay(item: unknown, maxChars: number): AnyRecord {
  const source = isRecord(item) ? item : {};
  const compact: AnyRecord = {
    id: typeof source.id === "string" ? source.id : undefined,
    type: typeof source.type === "string" ? source.type : "relay_truncated_item",
    role: typeof source.role === "string" ? source.role : undefined,
    itemId: typeof source.itemId === "string" ? source.itemId : undefined,
    turnId: typeof source.turnId === "string" ? source.turnId : undefined,
    turn_id: typeof source.turn_id === "string" ? source.turn_id : undefined,
    createdAt: scalarHistoryMetadata(source.createdAt),
    created_at: scalarHistoryMetadata(source.created_at),
    startedAt: scalarHistoryMetadata(source.startedAt),
    started_at: scalarHistoryMetadata(source.started_at),
    completedAt: scalarHistoryMetadata(source.completedAt),
    completed_at: scalarHistoryMetadata(source.completed_at),
    timestamp: scalarHistoryMetadata(source.timestamp),
    time: scalarHistoryMetadata(source.time),
    timeZoneIdentifier: scalarHistoryMetadata(source.timeZoneIdentifier),
    timeZone: scalarHistoryMetadata(source.timeZone),
    timezone: scalarHistoryMetadata(source.timezone),
    time_zone: scalarHistoryMetadata(source.time_zone),
    relayPayloadTruncated: true,
  };
  const tailText = maxChars > 0 ? firstRelayTextTail(item, maxChars) : "";
  if (tailText) compact.text = tailText;
  const clean: AnyRecord = {};
  for (const [key, value] of Object.entries(compact)) {
    if (value !== undefined) clean[key] = value;
  }
  return clean;
}

export function buildRelayHistoryCompactionTurn(
  omittedTurnCount: number,
  keptTurnCount: number,
  idSource: unknown = {},
): AnyRecord | null {
  if (omittedTurnCount <= 0) return null;
  const source = isRecord(idSource) ? idSource : {};
  const baseId = [
    typeof source.id === "string" ? source.id : "",
    typeof source.turnId === "string" ? source.turnId : "",
    typeof source.turn_id === "string" ? source.turn_id : "",
  ].find((value) => value.trim().length > 0) || "history";
  const text = [
    "Earlier conversation compacted for mobile loading.",
    "",
    `Older turns omitted: ${omittedTurnCount}`,
    `Recent turns kept: ${keptTurnCount}`,
    "Full history remains available on the Mac runtime.",
  ].join("\n");
  return {
    id: `remodex-history-compacted-${baseId}`,
    // A status-less turn reads as running to the phone's turn snapshot.
    status: "completed",
    remodexSynthetic: true,
    remodexHistoryCompacted: true,
    remodexOmittedTurnCount: omittedTurnCount,
    remodexKeptTurnCount: keptTurnCount,
    items: [
      {
        id: `remodex-history-compacted-item-${baseId}`,
        type: "assistant_message",
        role: "assistant",
        text,
        remodexSynthetic: true,
        remodexHistoryCompacted: true,
      },
    ],
  };
}

export function buildRelayHistoryCompactedThread(
  thread: AnyRecord,
  turns: unknown[],
  omittedTurnCount: number,
  keptTurnCount: number,
): AnyRecord {
  return {
    ...thread,
    turns,
    historyTailTruncatedForRelay: true,
    remodexHistoryCompacted: omittedTurnCount > 0,
    remodexOmittedTurnCount: omittedTurnCount,
    remodexKeptTurnCount: keptTurnCount,
  };
}

export function buildRelayCompactedHistoryTurns(
  allTurns: unknown[],
  keptTurns: unknown[],
  preOmittedTurnCount = 0,
  idSourceOverride: unknown = null,
): unknown[] {
  const omittedTurnCount = preOmittedTurnCount + Math.max(0, allTurns.length - keptTurns.length);
  const marker = buildRelayHistoryCompactionTurn(
    omittedTurnCount,
    keptTurns.length,
    idSourceOverride ?? allTurns[0],
  );
  return marker ? [marker, ...keptTurns] : keptTurns;
}

export function encodeRelayThreadPayload(parsed: AnyRecord, thread: AnyRecord): string | null {
  try {
    const result = isRecord(parsed.result) ? parsed.result : {};
    return JSON.stringify({ ...parsed, result: { ...result, thread } });
  } catch {
    return null;
  }
}

export interface RelayTrimOptions {
  softLimitBytes?: number;
  recentTurnTarget?: number;
  textTailLimit?: number;
}

export interface RelayTrimResult {
  /** Trimmed payload, or null when the payload already fits. */
  payload: string | null;
  omittedTurnCount: number;
  keptTurnCount: number;
}

/**
 * Trims a `thread/read` style payload down to the relay soft budget.
 * Returns payload=null when nothing needed trimming.
 */
export function trimThreadPayloadForRelay(
  parsed: unknown,
  options: RelayTrimOptions & { explicitThread?: unknown; preOmittedTurnCount?: number } = {},
): RelayTrimResult {
  const softLimitBytes = options.softLimitBytes ?? RELAY_THREAD_PAYLOAD_SOFT_LIMIT_BYTES;
  const recentTurnTarget = options.recentTurnTarget ?? RELAY_HISTORY_RECENT_TURN_TARGET;
  const textTailLimit = options.textTailLimit ?? RELAY_HISTORY_TEXT_TAIL_LIMIT_CHARS;
  const preOmittedTurnCount = Math.max(0, options.preOmittedTurnCount ?? 0);

  if (!isRecord(parsed)) {
    return { payload: null, omittedTurnCount: 0, keptTurnCount: 0 };
  }
  const explicit = options.explicitThread;
  const result = isRecord(parsed.result) ? parsed.result : null;
  const thread = isRecord(explicit) ? explicit : result && isRecord(result.thread) ? result.thread : null;
  if (!thread || !Array.isArray(thread.turns)) {
    return { payload: null, omittedTurnCount: 0, keptTurnCount: 0 };
  }

  let workingThread = thread;
  let encoded = encodeRelayThreadPayload(parsed, workingThread);
  if (encoded === null) {
    return { payload: null, omittedTurnCount: 0, keptTurnCount: 0 };
  }
  if (utf8ByteLength(encoded) <= softLimitBytes) {
    if (preOmittedTurnCount <= 0) {
      return {
        payload: explicit === undefined ? null : encoded,
        omittedTurnCount: 0,
        keptTurnCount: thread.turns.length,
      };
    }
    const compacted = buildRelayHistoryCompactedThread(
      thread,
      buildRelayCompactedHistoryTurns(thread.turns, thread.turns, preOmittedTurnCount, null),
      preOmittedTurnCount,
      thread.turns.length,
    );
    return {
      payload: encodeRelayThreadPayload(parsed, compacted) ?? encoded,
      omittedTurnCount: preOmittedTurnCount,
      keptTurnCount: thread.turns.length,
    };
  }

  const turns = thread.turns;
  // Binary search the smallest window of turns that fits, instead of re-encoding the
  // whole payload once per dropped turn (that turned a 4 MiB thread into seconds).
  const encodeKeeping = (keep: number): string | null => {
    const window = turns.slice(turns.length - keep);
    const candidate = buildRelayHistoryCompactedThread(
      thread,
      buildRelayCompactedHistoryTurns(turns, window, preOmittedTurnCount, null),
      preOmittedTurnCount + Math.max(0, turns.length - keep),
      keep,
    );
    const out = encodeRelayThreadPayload(parsed, candidate);
    return out !== null && utf8ByteLength(out) <= softLimitBytes ? out : null;
  };
  const startKeep = Math.min(turns.length, Math.max(1, recentTurnTarget));
  let bestPayload: string | null = null;
  let bestKeep = 0;
  let low = 1;
  let high = startKeep;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const out = encodeKeeping(mid);
    if (out !== null) {
      bestPayload = out;
      bestKeep = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  if (bestPayload !== null && bestKeep > 0) {
    return {
      payload: bestPayload,
      omittedTurnCount: preOmittedTurnCount + Math.max(0, turns.length - bestKeep),
      keptTurnCount: bestKeep,
    };
  }

  let trimmedTurns = turns.slice(turns.length - 1);
  workingThread = buildRelayHistoryCompactedThread(
    thread,
    buildRelayCompactedHistoryTurns(turns, trimmedTurns, preOmittedTurnCount, null),
    preOmittedTurnCount + Math.max(0, turns.length - 1),
    1,
  );

  const newestTurn = trimmedTurns[0];
  if (!isRecord(newestTurn) || !Array.isArray(newestTurn.items)) {
    return {
      payload: encodeRelayThreadPayload(parsed, workingThread),
      omittedTurnCount: preOmittedTurnCount + Math.max(0, turns.length - 1),
      keptTurnCount: 1,
    };
  }

  let trimmedItems = newestTurn.items.slice();
  const omittedTurns = preOmittedTurnCount + Math.max(0, turns.length - 1);
  while (trimmedItems.length > 0) {
    const compactedPrefix = buildRelayHistoryCompactionTurn(omittedTurns, 1, null);
    const keptTurn = { ...newestTurn, items: trimmedItems };
    const candidate = buildRelayHistoryCompactedThread(
      thread,
      compactedPrefix ? [compactedPrefix, keptTurn] : [keptTurn],
      omittedTurns,
      1,
    );
    encoded = encodeRelayThreadPayload(parsed, candidate);
    if (encoded !== null && utf8ByteLength(encoded) <= softLimitBytes) {
      return { payload: encoded, omittedTurnCount: omittedTurns, keptTurnCount: 1 };
    }
    if (trimmedItems.length === 1) {
      const compactedItem = compactHistoryItemForRelay(trimmedItems[0], textTailLimit);
      const compactedTurn = { ...newestTurn, items: [compactedItem] };
      const compacted = buildRelayHistoryCompactedThread(
        thread,
        compactedPrefix ? [compactedPrefix, compactedTurn] : [compactedTurn],
        omittedTurns,
        1,
      );
      return {
        payload: encodeRelayThreadPayload(parsed, compacted),
        omittedTurnCount: omittedTurns,
        keptTurnCount: 1,
      };
    }
    trimmedItems = trimmedItems.slice(1);
  }

  return {
    payload: encodeRelayThreadPayload(parsed, workingThread),
    omittedTurnCount: omittedTurns,
    keptTurnCount: 1,
  };
}

/**
 * Applies the relay budget to any JSON-RPC reply. Thread reads get history
 * compaction; everything else keeps its envelope and only text tails shrink.
 */
export function fitRelayPayload(
  rawMessage: string,
  options: RelayTrimOptions = {},
): string {
  const softLimitBytes = options.softLimitBytes ?? RELAY_THREAD_PAYLOAD_SOFT_LIMIT_BYTES;
  const textTailLimit = options.textTailLimit ?? RELAY_HISTORY_TEXT_TAIL_LIMIT_CHARS;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    return rawMessage;
  }
  if (!isRecord(parsed)) return rawMessage;
  if (utf8ByteLength(rawMessage) <= softLimitBytes) return rawMessage;

  const trimmed = trimThreadPayloadForRelay(parsed, {
    ...options,
    softLimitBytes,
    textTailLimit,
  });
  if (trimmed.payload !== null) return trimmed.payload;

  const result = isRecord(parsed.result) ? parsed.result : null;
  if (result) {
    const nextResult: AnyRecord = { ...result };
    let changed = false;
    for (const [key, value] of Object.entries(result)) {
      if (typeof value === "string" && value.length > textTailLimit) {
        nextResult[key] = truncateRelayTextTail(value, textTailLimit);
        changed = true;
        continue;
      }
      const next = truncateHistoryItemTextForRelay(value, textTailLimit);
      if (next !== value) {
        nextResult[key] = next;
        changed = true;
      }
    }
    if (changed) {
      nextResult.relayTextTailTruncated = true;
      return JSON.stringify({ ...parsed, result: nextResult });
    }
  }
  return rawMessage;
}
