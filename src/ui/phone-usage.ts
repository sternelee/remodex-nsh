// ChatGPT rate-limit buckets, shown on the phone's account screen.
//
// The original app reads `account/rateLimits/read` and merges the realtime
// `account/rateLimits/updated` notifications into the same buckets
// (`CodexService+Status.swift:116` and `Models/CodexRateLimitStatus.swift`).
// Runtimes disagree about the payload shape, so both the keyed
// (`rateLimitsByLimitId`) and flattened (`primary`/`secondary`) forms are read,
// and windows are labelled by their duration the way the status sheet does.

import { asTrimmedString, isJsonObject } from "../core/json";
import type { JsonObject, JsonValue } from "../core/json";

export interface PhoneRateLimitWindow {
  usedPercent: number;
  durationMins: number | null;
  /** Epoch milliseconds, or null when the payload had no reset time. */
  resetsAt: number | null;
}

export interface PhoneRateLimitBucket {
  limitId: string;
  limitName: string | null;
  primary: PhoneRateLimitWindow | null;
  secondary: PhoneRateLimitWindow | null;
}

export interface PhoneRateLimitRow {
  id: string;
  label: string;
  window: PhoneRateLimitWindow;
}

function firstInt(record: JsonObject, keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
      return Math.trunc(Number(value));
    }
  }
  return null;
}

function firstText(record: JsonObject, keys: string[]): string | null {
  for (const key of keys) {
    const value = asTrimmedString(record[key]);
    if (value) return value;
  }
  return null;
}

/** Seconds or milliseconds, matching the original's `> 10_000_000_000` split. */
function resetToMillis(record: JsonObject): number | null {
  const keys = ["resetsAt", "resets_at", "resetAt", "reset_at"];
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value > 10_000_000_000 ? value : value * 1000;
    }
    const text = asTrimmedString(value);
    if (text) {
      const parsed = Date.parse(text);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

export function rateLimitWindowFrom(value: JsonValue): PhoneRateLimitWindow | null {
  if (!isJsonObject(value)) return null;
  return {
    usedPercent: firstInt(value, ["usedPercent", "used_percent"]) ?? 0,
    durationMins: firstInt(value, [
      "windowDurationMins",
      "window_duration_mins",
      "windowMinutes",
      "window_minutes",
    ]),
    resetsAt: resetToMillis(value),
  };
}

function bucketFrom(limitId: string | null, value: JsonValue): PhoneRateLimitBucket | null {
  if (!isJsonObject(value)) return null;
  const primary = rateLimitWindowFrom(value.primary ?? value.primary_window ?? null);
  const secondary = rateLimitWindowFrom(value.secondary ?? value.secondary_window ?? null);
  if (!primary && !secondary) return null;
  return {
    limitId: limitId || firstText(value, ["limitId", "limit_id", "id"]) || "primary",
    limitName: firstText(value, ["limitName", "limit_name", "name"]),
    primary,
    secondary,
  };
}

function hasDirectWindows(value: JsonObject): boolean {
  return (
    value.primary !== undefined ||
    value.secondary !== undefined ||
    value.primary_window !== undefined ||
    value.secondary_window !== undefined
  );
}

/**
 * Both accepted shapes: keyed buckets, a nested `rateLimits`, a `result`
 * envelope, and the flattened account snapshot (which becomes one row per
 * window, exactly like `decodeDirectRateLimitBuckets`).
 */
export function decodeRateLimitBuckets(value: JsonValue): PhoneRateLimitBucket[] {
  if (!isJsonObject(value)) return [];
  const keyed = isJsonObject(value.rateLimitsByLimitId)
    ? value.rateLimitsByLimitId
    : isJsonObject(value.rate_limits_by_limit_id)
      ? value.rate_limits_by_limit_id
      : null;
  if (keyed) {
    const decoded: PhoneRateLimitBucket[] = [];
    for (const limitId of Object.keys(keyed)) {
      const bucket = bucketFrom(limitId, keyed[limitId] ?? null);
      if (bucket) decoded.push(bucket);
    }
    if (decoded.length > 0) return decoded;
  }

  const nested = isJsonObject(value.rateLimits)
    ? value.rateLimits
    : isJsonObject(value.rate_limits)
      ? value.rate_limits
      : null;
  if (nested) {
    if (hasDirectWindows(nested)) {
      const buckets = directBuckets(nested);
      if (buckets.length > 0) return buckets;
    }
    const single = bucketFrom(null, nested);
    if (single) return [single];
  }

  if (isJsonObject(value.result)) return decodeRateLimitBuckets(value.result);
  if (hasDirectWindows(value)) return directBuckets(value);
  return [];
}

function directBuckets(value: JsonObject): PhoneRateLimitBucket[] {
  const buckets: PhoneRateLimitBucket[] = [];
  const primary = rateLimitWindowFrom(value.primary ?? value.primary_window ?? null);
  if (primary) {
    buckets.push({
      limitId: "primary",
      limitName: firstText(value, ["limitName", "limit_name", "name"]),
      primary,
      secondary: null,
    });
  }
  const secondary = rateLimitWindowFrom(value.secondary ?? value.secondary_window ?? null);
  if (secondary) {
    buckets.push({
      limitId: "secondary",
      limitName: firstText(value, ["secondaryName", "secondary_name"]),
      primary: secondary,
      secondary: null,
    });
  }
  return buckets;
}

/** Real replies arrive with the buckets under `result`; updates carry `params`. */
export function rateLimitBucketsFromMessage(value: JsonValue): PhoneRateLimitBucket[] {
  if (!isJsonObject(value)) return [];
  const result = isJsonObject(value.result) ? value.result : null;
  if (result) {
    const buckets = decodeRateLimitBuckets(result);
    if (buckets.length > 0) return buckets;
  }
  return decodeRateLimitBuckets(value);
}

/** Same merge rule: a partial update overlays the buckets it names. */
export function mergeRateLimitBuckets(
  existing: PhoneRateLimitBucket[],
  incoming: PhoneRateLimitBucket[]
): PhoneRateLimitBucket[] {
  if (existing.length === 0) return incoming;
  if (incoming.length === 0) return existing;
  const merged = new Map(existing.map((bucket) => [bucket.limitId, bucket]));
  for (const bucket of incoming) {
    const current = merged.get(bucket.limitId);
    merged.set(
      bucket.limitId,
      current
        ? {
            limitId: bucket.limitId,
            limitName: bucket.limitName ?? current.limitName,
            primary: bucket.primary ?? current.primary,
            secondary: bucket.secondary ?? current.secondary,
          }
        : bucket
    );
  }
  return Array.from(merged.values());
}

const WEEK_MINS = 7 * 24 * 60;
const DAY_MINS = 24 * 60;

/** "Weekly", "5h", "3d" — the status sheet's duration labels. */
export function durationLabel(minutes: number | null): string | null {
  if (!minutes || minutes <= 0) return null;
  if (minutes % WEEK_MINS === 0) {
    return minutes === WEEK_MINS ? "Weekly" : `${minutes / WEEK_MINS}w`;
  }
  if (minutes % DAY_MINS === 0) return `${minutes / DAY_MINS}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function clamped(usedPercent: number): number {
  return Math.min(Math.max(Math.round(usedPercent), 0), 100);
}

/** One row per window, labelled by duration or bucket name. */
export function rateLimitRows(buckets: PhoneRateLimitBucket[]): PhoneRateLimitRow[] {
  const rows: PhoneRateLimitRow[] = [];
  for (const bucket of buckets) {
    const fallback = bucket.limitName ?? bucket.limitId;
    if (bucket.primary) {
      rows.push({
        id: `${bucket.limitId}-primary`,
        label: durationLabel(bucket.primary.durationMins) ?? fallback,
        window: bucket.primary,
      });
    }
    if (bucket.secondary) {
      rows.push({
        id: `${bucket.limitId}-secondary`,
        label: durationLabel(bucket.secondary.durationMins) ?? fallback,
        window: bucket.secondary,
      });
    }
  }
  return rows;
}

/**
 * The sheet renders one row per label; when two buckets report the same label
 * the fuller (or sooner-resetting) one wins.
 */
export function visibleRateLimitRows(buckets: PhoneRateLimitBucket[]): PhoneRateLimitRow[] {
  const byLabel = new Map<string, PhoneRateLimitRow>();
  for (const row of rateLimitRows(buckets)) {
    const current = byLabel.get(row.label);
    if (!current) {
      byLabel.set(row.label, row);
      continue;
    }
    const used = clamped(row.window.usedPercent);
    const currentUsed = clamped(current.window.usedPercent);
    if (used !== currentUsed) {
      if (used > currentUsed) byLabel.set(row.label, row);
      continue;
    }
    const reset = row.window.resetsAt;
    const currentReset = current.window.resetsAt;
    if (currentReset === null && reset !== null) byLabel.set(row.label, row);
    else if (currentReset !== null && reset !== null && reset < currentReset) byLabel.set(row.label, row);
  }
  return Array.from(byLabel.values()).sort((left, right) => {
    const leftMins = left.window.durationMins ?? Number.MAX_SAFE_INTEGER;
    const rightMins = right.window.durationMins ?? Number.MAX_SAFE_INTEGER;
    if (leftMins === rightMins) return left.label.localeCompare(right.label);
    return leftMins - rightMins;
  });
}

/** "62% used · resets 4h" — compact enough for the phone's detail rows. */
export function rateLimitRowSummary(row: PhoneRateLimitRow, now: number): string {
  const used = clamped(row.window.usedPercent);
  const parts = [`${used}% used`];
  if (row.window.resetsAt !== null) {
    const minutesLeft = Math.max(0, Math.round((row.window.resetsAt - now) / 60_000));
    parts.push(minutesLeft <= 0 ? "resets soon" : `resets in ${durationLabel(minutesLeft) ?? `${minutesLeft}m`}`);
  }
  return parts.join(" · ");
}
