// Reads Codex context-window usage out of local rollout files.
//
// Codex writes one JSONL rollout per thread under ~/.codex/sessions/YYYY/MM/DD/.
// The phone asks for `thread/contextWindow/read`; answering from disk keeps that
// read cheap and avoids a round-trip through the app-server.

import { asNumber, asTrimmedString, isJsonObject, parseJsonObject } from "../core/json";
import type { JsonValue } from "../core/json";

/** Default tail of the rollout file examined for the newest token count. */
export const DEFAULT_CONTEXT_READ_SCAN_BYTES = 512 * 1024;
/** Cap on rollout files considered before giving up. */
export const DEFAULT_CONTEXT_READ_CANDIDATE_LIMIT = 200;

export interface ContextUsage {
  tokensUsed: number;
  tokenLimit: number;
}

export interface RolloutFile {
  path: string;
  mtimeMs: number;
}

export interface RolloutFileSystem {
  /** Lists rollout candidates newest-first; only files named `*.jsonl` are required. */
  listRolloutFiles(sessionsRoot: string): Promise<RolloutFile[]>;
  /** Reads up to `maxBytes` from the end of a file (whole file when smaller). */
  readTail(path: string, maxBytes: number): Promise<Uint8Array>;
}

export interface ContextUsageResult {
  rolloutPath: string;
  usage: ContextUsage;
}

function positiveInteger(value: JsonValue | undefined): number | null {
  const direct = asNumber(value);
  if (direct !== null) return Math.max(0, Math.trunc(direct));
  const text = asTrimmedString(value);
  if (text === null) return null;
  const parsed = Number.parseInt(text, 10);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : null;
}

function firstPositive(values: (JsonValue | undefined)[]): number | null {
  for (const value of values) {
    const parsed = positiveInteger(value);
    if (parsed !== null && parsed > 0) return parsed;
  }
  return null;
}

/**
 * Turns one `token_count` event into the app-facing usage pair.
 * The last-turn snapshot wins over lifetime totals so the phone shows the
 * active context load rather than every token the session ever spent.
 */
export function contextUsageFromTokenCountPayload(payload: JsonValue | undefined): ContextUsage | null {
  if (!isJsonObject(payload)) return null;
  const info = payload.info;
  if (!isJsonObject(info)) return null;

  const usageRoot = [info.last_token_usage, info.lastTokenUsage, info.total_token_usage, info.totalTokenUsage]
    .find((candidate) => isJsonObject(candidate));
  const tokenLimit = firstPositive([
    info.model_context_window,
    info.modelContextWindow,
    info.context_window,
    info.contextWindow,
  ]);
  if (tokenLimit === null) return null;

  const record = isJsonObject(usageRoot) ? usageRoot : {};
  const totalTokens = firstPositive([record.total_tokens, record.totalTokens]);
  const tokensUsed = totalTokens
    ?? sumPositive([
      record.input_tokens ?? record.inputTokens,
      record.output_tokens ?? record.outputTokens,
      record.reasoning_output_tokens ?? record.reasoningOutputTokens,
    ]);
  if (tokensUsed === null) return null;

  return { tokensUsed: Math.min(tokensUsed, tokenLimit), tokenLimit };
}

function sumPositive(values: (JsonValue | undefined)[]): number | null {
  let total = 0;
  let found = false;
  for (const value of values) {
    const parsed = positiveInteger(value);
    if (parsed === null) continue;
    found = true;
    total += parsed;
  }
  return found ? total : null;
}

/** Extracts a usage snapshot from one rollout line when it is a token-count event. */
export function extractContextUsageFromRolloutLine(line: string): ContextUsage | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const parsed = parseJsonObject(trimmed);
  if (!parsed) return null;
  if (asTrimmedString(parsed.type) !== "event_msg") return null;
  const payload = parsed.payload;
  if (!isJsonObject(payload)) return null;
  if (asTrimmedString(payload.type) !== "token_count") return null;
  return contextUsageFromTokenCountPayload(payload);
}

/** Scans a rollout tail (or whole file) and returns the newest usage snapshot. */
export function readUsageFromText(text: string): ContextUsage | null {
  let latest: ContextUsage | null = null;
  for (const line of text.split("\n")) {
    const usage = extractContextUsageFromRolloutLine(line);
    if (usage) latest = usage;
  }
  return latest;
}

function matchesThread(file: RolloutFile, threadId: string): boolean {
  const name = file.path;
  if (!threadId) return true;
  return name.includes(threadId);
}

/**
 * Finds the newest rollout for a thread and reads its latest token-count event.
 * Returns null when the thread has no rollout file or none carries usage yet.
 */
export async function readLatestContextWindowUsage(options: {
  threadId: string;
  turnId?: string | null;
  sessionsRoot: string;
  fs: RolloutFileSystem;
  scanBytes?: number;
  candidateLimit?: number;
  decode?: (bytes: Uint8Array) => string;
}): Promise<ContextUsageResult | null> {
  const threadId = options.threadId.trim();
  if (!threadId) return null;
  const scanBytes = options.scanBytes ?? DEFAULT_CONTEXT_READ_SCAN_BYTES;
  const candidateLimit = options.candidateLimit ?? DEFAULT_CONTEXT_READ_CANDIDATE_LIMIT;
  const decode = options.decode ?? ((bytes: Uint8Array) => new TextDecoder().decode(bytes));

  const files = (await options.fs.listRolloutFiles(options.sessionsRoot))
    .filter((file) => file.path.endsWith(".jsonl") && matchesThread(file, threadId))
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
    .slice(0, candidateLimit);

  for (const file of files) {
    if (options.turnId) {
      // Turn ids appear inside the file, not in its name; the tail scan below
      // still covers the newest turn of the matching thread.
    }
    const bytes = await options.fs.readTail(file.path, scanBytes);
    if (bytes.byteLength === 0) continue;
    let text = decode(bytes);
    if (bytes.byteLength >= scanBytes) {
      // Drop the leading partial line so a torn record cannot parse as garbage.
      const firstBreak = text.indexOf("\n");
      if (firstBreak >= 0) text = text.slice(firstBreak + 1);
    }
    const usage = readUsageFromText(text);
    if (usage) return { rolloutPath: file.path, usage };
  }
  return null;
}
