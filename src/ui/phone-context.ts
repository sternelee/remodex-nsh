// FILE: phone-context.ts
// Purpose: Reads how full a task's context window is, from the shapes the runtime actually sends.
// Layer: UI model
// Exports: ContextUsage, contextUsageFromNotification, contextUsageFromReply, mergeContextUsage,
//          contextUsagePercent, compactTokenCount, contextUsageLabel, contextUsageDetail,
//          contextUsageTone, contextUsageBarWidth
// Depends on: ../core/json

import { asNumber, asObject, asTrimmedString, firstString } from "../core/json";

/** Tokens in a task's context, and the window they sit inside. */
export interface ContextUsage {
  used: number | null;
  limit: number | null;
  percent: number | null;
}

// The runtime has spelled these two numbers several ways across versions; the
// iOS app accepts the same sets, so anything it can read this can read too.
const USED_KEYS = [
  "tokensUsed",
  "tokens_used",
  "usedTokens",
  "used_tokens",
  "contextTokensUsed",
  "context_tokens_used",
  "totalTokens",
  "total_tokens",
  "inputTokens",
  "input_tokens",
];

const LIMIT_KEYS = [
  "tokenLimit",
  "token_limit",
  "maxTokens",
  "max_tokens",
  "contextWindow",
  "context_window",
  "contextSize",
  "context_size",
  "maxContextTokens",
  "max_context_tokens",
  "inputTokenLimit",
  "input_token_limit",
  "maxInputTokens",
  "max_input_tokens",
  "limit",
  "window",
];

// A notification nests its numbers under one of these; the reply is flatter.
const NESTED_KEYS = ["usage", "event", "info", "last_token_usage", "lastTokenUsage", "result", "data"];

function readNumbers(source: unknown): ContextUsage | null {
  const record = asObject(source);
  if (!record) return null;
  let used: number | null = null;
  let limit: number | null = null;
  for (const key of USED_KEYS) {
    const value = asNumber(record[key]);
    if (value !== null && value >= 0) {
      used = value;
      break;
    }
  }
  for (const key of LIMIT_KEYS) {
    const value = asNumber(record[key]);
    if (value !== null && value > 0) {
      limit = value;
      break;
    }
  }
  if (used === null && limit === null) return null;
  // The runtime sometimes sends a percentage instead of the two counts.
  const percent = asNumber(record.percent ?? record.percentUsed ?? record.contextPercent);
  return finish({ used, limit, percent: percent === null ? null : clampPercent(percent) });
}

function finish(usage: ContextUsage): ContextUsage {
  const percent =
    usage.used !== null && usage.limit !== null && usage.limit > 0
      ? clampPercent((usage.used / usage.limit) * 100)
      : usage.percent === null
        ? null
        : clampPercent(usage.percent);
  return { used: usage.used, limit: usage.limit, percent };
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  return value > 100 ? 100 : Math.round(value);
}

/**
 * `thread/tokenUsage/updated` carries the thread id at the top and the numbers
 * under `usage`, an envelope's `params`, or the payload itself.
 */
export function contextUsageFromNotification(
  params: unknown,
): { threadId: string; usage: ContextUsage } | null {
  const record = asObject(params);
  if (!record) return null;
  const threadId =
    asTrimmedString(record.threadId) ||
    asTrimmedString(record.thread_id) ||
    asTrimmedString(asObject(record.event)?.threadId) ||
    asTrimmedString(asObject(record.event)?.thread_id) ||
    firstString(record, ["thread", "conversationId"]);
  if (!threadId) return null;
  for (const key of NESTED_KEYS) {
    const nested = readNumbers(record[key]);
    if (nested) return { threadId, usage: nested };
  }
  const plain = readNumbers(record);
  return plain ? { threadId, usage: plain } : null;
}

/** `thread/contextWindow/read` answers, whatever wrapper it chose today. */
export function contextUsageFromReply(reply: unknown): ContextUsage | null {
  const record = asObject(reply);
  if (!record) return null;
  const direct = readNumbers(record);
  if (direct) return direct;
  for (const key of NESTED_KEYS) {
    const nested = readNumbers(record[key]);
    if (nested) return nested;
  }
  return null;
}

/**
 * Later frames often carry only one of the two numbers; the other one is still
 * true, so it survives the merge instead of flickering back to unknown.
 */
export function mergeContextUsage(
  previous: ContextUsage | null | undefined,
  next: ContextUsage | null | undefined,
): ContextUsage | null {
  if (!previous) return next ?? null;
  if (!next) return previous;
  const merged: ContextUsage = {
    used: next.used ?? previous.used,
    limit: next.limit ?? previous.limit,
    percent: next.percent ?? previous.percent,
  };
  return finish(merged);
}

export function contextUsagePercent(usage: ContextUsage | null | undefined): number | null {
  if (!usage) return null;
  if (usage.used !== null && usage.limit !== null && usage.limit > 0) {
    return clampPercent((usage.used / usage.limit) * 100);
  }
  return usage.percent === null ? null : clampPercent(usage.percent);
}

/** Short numbers, the way the composer shows them: 950, 18.4k, 272k, 1.2M. */
export function compactTokenCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return "?";
  if (value < 1000) return String(Math.round(value));
  if (value < 100_000) return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (value < 1_000_000) return `${Math.round(value / 1000)}k`;
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** The corner label: "62% of 272k", or just the count when the window is unknown. */
export function contextUsageLabel(usage: ContextUsage | null | undefined): string {
  if (!usage) return "Context unknown";
  const percent = contextUsagePercent(usage);
  if (percent !== null && usage.limit !== null) return `${percent}% of ${compactTokenCount(usage.limit)}`;
  if (percent !== null) return `${percent}% of context`;
  if (usage.used !== null) return `${compactTokenCount(usage.used)} tokens`;
  return "Context unknown";
}

/** The fuller line for the status row: both numbers when both are known. */
export function contextUsageDetail(usage: ContextUsage | null | undefined): string {
  if (!usage) return "The runtime has not reported context usage for this task.";
  if (usage.used !== null && usage.limit !== null) {
    return `${compactTokenCount(usage.used)} of ${compactTokenCount(usage.limit)} tokens`;
  }
  if (usage.used !== null) return `${compactTokenCount(usage.used)} tokens used`;
  if (usage.limit !== null) return `${compactTokenCount(usage.limit)} token window`;
  return "The runtime has not reported context usage for this task.";
}

/**
 * Three tones rather than a gradient: a task that is nearly full is worth a
 * different colour than one that is half done, and compaction is the action.
 */
export function contextUsageTone(usage: ContextUsage | null | undefined): "neutral" | "ok" | "warn" | "blocked" {
  const percent = contextUsagePercent(usage);
  if (percent === null) return "neutral";
  if (percent >= 90) return "blocked";
  if (percent >= 75) return "warn";
  return "ok";
}

/** Width for the bar, clamped so a 120% report cannot overflow its track. */
export function contextUsageBarWidth(usage: ContextUsage | null | undefined): `${number}%` {
  const percent = contextUsagePercent(usage);
  return `${percent === null ? 0 : percent}%`;
}
