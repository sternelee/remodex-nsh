// Timestamp handling for bridge payloads.
//
// Codex and the bridge are loose about time formats: thread payloads mix Unix
// seconds, milliseconds, microseconds and nanoseconds with ISO-8601 strings.
// This mirrors the iPhone app's parser so both ends sort identically.

/** 2000-01-01T00:00:00Z — server dates older than this are treated as placeholders. */
export const TRUSTWORTHY_DATE_FLOOR_MS = 946_684_800_000;

const THRESHOLD_NANOS = 1_000_000_000_000_000_000;
const THRESHOLD_MICROS = 1_000_000_000_000_000;
const THRESHOLD_MILLIS = 10_000_000_000;

/** Converts a numeric Unix timestamp in seconds/ms/µs/ns to milliseconds. */
export function decodeUnixTimestamp(rawValue: number): number {
  if (!Number.isFinite(rawValue)) {
    return Number.NaN;
  }
  const absoluteValue = Math.abs(rawValue);
  let secondsValue = rawValue;
  if (absoluteValue >= THRESHOLD_NANOS) {
    secondsValue = rawValue / 1_000_000_000;
  } else if (absoluteValue >= THRESHOLD_MICROS) {
    secondsValue = rawValue / 1_000_000;
  } else if (absoluteValue >= THRESHOLD_MILLIS) {
    secondsValue = rawValue / 1_000;
  }
  return secondsValue * 1000;
}

const ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * Parses an ISO-8601 internet date-time. Kept explicit instead of relying on
 * `Date.parse` because Safari/QuickJS reject fractional seconds on some forms
 * and the bridge emits them regularly.
 */
export function parseIsoTimestamp(value: string): number | null {
  const match = ISO_PATTERN.exec(value.trim());
  if (!match) {
    return null;
  }
  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  const millis = fraction ? Number(`${fraction}000`.slice(0, 3)) : 0;
  let offsetMinutes = 0;
  if (zone && zone !== "Z") {
    const sign = zone.startsWith("-") ? -1 : 1;
    const normalized = zone.replace(":", "").slice(1);
    offsetMinutes = sign * (Number(normalized.slice(0, 2)) * 60 + Number(normalized.slice(2, 4)));
  }
  const utcMillis = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second ?? "0"),
    millis,
  );
  return utcMillis - offsetMinutes * 60_000;
}

/**
 * Parses a bridge timestamp into epoch milliseconds, or null when the value is
 * blank or unusable.
 */
export function parseTimestamp(value: unknown): number | null {
  if (typeof value === "number") {
    const parsed = decodeUnixTimestamp(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && /^[-+]?\d+(\.\d+)?$/.test(trimmed)) {
    return decodeUnixTimestamp(numeric);
  }
  return parseIsoTimestamp(trimmed);
}

/** True when a server-provided date looks real rather than an epoch placeholder. */
export function isTrustworthyServerDate(millis: number): boolean {
  return millis >= TRUSTWORTHY_DATE_FLOOR_MS;
}

/** Formats epoch milliseconds as `YYYY-MM-DD HH:mm` in the given offset. */
export function formatClock(millis: number, options: { seconds?: boolean; timeZone?: string } = {}): string {
  if (!Number.isFinite(millis)) {
    return "";
  }
  const date = new Date(millis);
  const parts = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: options.seconds ? "2-digit" : undefined,
    hour12: false,
    timeZone: options.timeZone,
  }).formatToParts(date);
  const lookup = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const clock = `${lookup("hour")}:${lookup("minute")}`;
  return options.seconds ? `${clock}:${lookup("second")}` : clock;
}

/** Human-friendly relative age such as "3m", "2h", "5d". */
export function formatRelativeAge(millis: number, nowMillis: number): string {
  const deltaMs = Math.max(0, nowMillis - millis);
  const seconds = Math.floor(deltaMs / 1000);
  if (seconds < 60) return "now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.floor(days / 365)}y`;
}
