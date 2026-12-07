// Thread goals, the way the original iPhone client models them.
//
// The app-server persists one goal per thread (`thread/goal/set|get|clear`) and
// broadcasts `thread/goal/updated` / `thread/goal/cleared`. A goal survives
// reconnects, so the phone keeps a small mirror and a chip instead of a banner.

import type { JsonValue } from "../core/json";
import { asObject, asTrimmedString } from "../core/json";

export type PhoneGoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usageLimited"
  | "budgetLimited"
  | "complete";

const GOAL_STATUSES: PhoneGoalStatus[] = [
  "active",
  "paused",
  "blocked",
  "usageLimited",
  "budgetLimited",
  "complete",
];

export interface PhoneThreadGoal {
  threadId: string;
  objective: string;
  status: PhoneGoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

/** What a `thread/goal/set` call may change; omitted fields keep the server value. */
export interface PhoneGoalUpdate {
  objective?: string;
  status?: PhoneGoalStatus;
  /** `keep` leaves the budget alone, `null` removes it, a number sets it. */
  tokenBudget?: number | null;
}

export function goalStatusLabel(status: PhoneGoalStatus): string {
  switch (status) {
    case "active":
      return "Active";
    case "paused":
      return "Paused";
    case "blocked":
      return "Blocked";
    case "usageLimited":
      return "Usage Limited";
    case "budgetLimited":
      return "Budget Limited";
    case "complete":
      return "Complete";
  }
}

/** Only an active goal drives automatic continuation on the app-server. */
export function goalCanContinue(goal: PhoneThreadGoal): boolean {
  return goal.status === "active";
}

/** States the UI may resume back to `active`. */
export function goalIsResumable(goal: PhoneThreadGoal): boolean {
  return goal.status === "paused" || goal.status === "blocked" || goal.status === "usageLimited";
}

export function goalIsTerminal(goal: PhoneThreadGoal): boolean {
  return goal.status === "budgetLimited" || goal.status === "complete";
}

/** Budgeted goals show tokens; unbudgeted ones show elapsed time, like the TUI. */
export function goalUsageSummary(goal: PhoneThreadGoal): string {
  if (goal.tokenBudget !== null) {
    return `${formatTokenCount(goal.tokensUsed)} / ${formatTokenCount(goal.tokenBudget)} tokens`;
  }
  return formatElapsedSeconds(goal.timeUsedSeconds);
}

export function formatTokenCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) {
    const value = count / 1_000;
    return value % 1 === 0 ? `${Math.trunc(value)}K` : `${value.toFixed(1)}K`;
  }
  return `${count}`;
}

export function formatElapsedSeconds(seconds: number): string {
  const clamped = Math.max(0, Math.trunc(seconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return `${minutes}m`;
  return `${clamped}s`;
}

function wholeNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    return Math.trunc(Number(value));
  }
  return null;
}

function goalStatus(value: unknown): PhoneGoalStatus | null {
  const text = asTrimmedString(value);
  if (!text) return null;
  const normalized = text.replace(/[_\-\s]/g, "").toLowerCase();
  for (const candidate of GOAL_STATUSES) {
    if (candidate.toLowerCase() === normalized) return candidate;
  }
  return null;
}

/**
 * Reads a goal out of a `thread/goal/*` payload. A missing objective or an
 * unknown status means "not a goal", which the original also refuses to guess.
 */
export function goalFrom(value: JsonValue | undefined): PhoneThreadGoal | null {
  const record = asObject(value);
  if (!record) return null;
  const threadId = asTrimmedString(record.threadId) || asTrimmedString(record.thread_id);
  const objective = asTrimmedString(record.objective);
  const status = goalStatus(record.status);
  if (!threadId || !objective || !status) return null;
  return {
    threadId,
    objective,
    status,
    tokenBudget: wholeNumber(record.tokenBudget ?? record.token_budget),
    tokensUsed: wholeNumber(record.tokensUsed ?? record.tokens_used) ?? 0,
    timeUsedSeconds: wholeNumber(record.timeUsedSeconds ?? record.time_used_seconds) ?? 0,
    createdAt: wholeNumber(record.createdAt ?? record.created_at) ?? 0,
    updatedAt: wholeNumber(record.updatedAt ?? record.updated_at) ?? 0,
  };
}

/** The goal in a `thread/goal/set|get` answer (`result.goal`) or a bare payload. */
export function goalFromReply(value: JsonValue | undefined): PhoneThreadGoal | null {
  const record = asObject(value);
  if (!record) return null;
  return goalFrom(record.goal) ?? goalFrom(value);
}

/** The `params` for `thread/goal/set`; the wire needs explicit null to clear a budget. */
export function goalSetParams(threadId: string, update: PhoneGoalUpdate): Record<string, JsonValue> {
  const params: Record<string, JsonValue> = { threadId };
  if (typeof update.objective === "string") params.objective = update.objective;
  if (update.status) params.status = update.status;
  if (update.tokenBudget === null) params.tokenBudget = null;
  else if (typeof update.tokenBudget === "number") params.tokenBudget = update.tokenBudget;
  return params;
}

/** A positive whole budget, or an error the sheet can show. */
export function parseGoalBudget(input: string): { budget: number | null } | { error: string } {
  const text = input.trim();
  if (!text) return { budget: null };
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0 || Math.trunc(value) !== value) {
    return { error: "Token budget must be a positive whole number." };
  }
  return { budget: Math.trunc(value) };
}

export const GOAL_UNSUPPORTED_MESSAGE =
  "Goals are not available on the connected Codex runtime. Update the Codex CLI on your Mac (npm install -g @openai/codex@latest) and enable the goals feature.";
export const GOAL_EPHEMERAL_MESSAGE =
  "Goals need a saved chat. This chat is temporary, so a goal cannot be attached to it.";

/**
 * Turns a server-side goal failure into the same actionable text the original
 * shows, so the phone never prints a raw RPC code.
 */
export function goalErrorMessage(message: string, code?: number | null): string {
  const text = message.trim();
  const lower = text.toLowerCase();
  if (lower.includes("ephemeral thread does not support goals") || lower.includes("thread goals require a persisted thread")) {
    return GOAL_EPHEMERAL_MESSAGE;
  }
  if (lower.includes("goals feature is disabled") || code === -32601) return GOAL_UNSUPPORTED_MESSAGE;
  return text;
}

/** The chip next to the task title: status plus how much of the goal is spent. */
export function goalChip(goal: PhoneThreadGoal): string {
  return `${goalStatusLabel(goal.status)} · ${goalUsageSummary(goal)}`;
}
