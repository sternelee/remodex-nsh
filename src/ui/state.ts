// Presentation logic for the bridge window, kept free of the UI so it can be
// exercised headless. Every string here mirrors what the iPhone app shows.

import { asArray, asNumber, asTrimmedString, firstString, isJsonObject } from "../core/json";
import type { JsonValue } from "../core/json";
import { formatRelativeAge, formatClock } from "../core/time";

export interface BridgeSnapshot {
  connectionStatus?: string | null;
  encrypted?: boolean;
  phoneDeviceId?: string | null;
  relayUrl?: string | null;
  sessionId?: string | null;
  lastError?: string | null;
  codexLaunchState?: string | null;
}

export type ConnectionTone = "live" | "handshake" | "reconnecting" | "offline" | "blocked";

export interface ConnectionSummary {
  label: string;
  tone: ConnectionTone;
  hint: string;
}

const UPDATE_REQUIRED_HINT = "Update the iPhone app from the App Store to reconnect.";

/** Mirrors the phone's connection labels, from the bridge's own view. */
export function summarizeConnection(snapshot: BridgeSnapshot, now: number): ConnectionSummary {
  const lastError = asTrimmedString(snapshot.lastError) ?? "";
  if (/update_required|ios_app_update_required|minimumSupportedAppVersion/i.test(lastError)) {
    return { label: "Update required", tone: "blocked", hint: UPDATE_REQUIRED_HINT };
  }
  if (snapshot.encrypted === true) {
    return {
      label: "End-to-end encrypted",
      tone: "live",
      hint: snapshot.phoneDeviceId
        ? `Paired with ${shortDeviceId(snapshot.phoneDeviceId)}`
        : "Waiting for the phone's first message",
    };
  }
  const status = asTrimmedString(snapshot.connectionStatus) ?? "idle";
  if (status === "connected") {
    return {
      label: "Secure handshake in progress",
      tone: "handshake",
      hint: "The phone is connected through the relay and pairing its keys.",
    };
  }
  if (status === "disconnected") {
    return {
      label: "Reconnecting securely",
      tone: "reconnecting",
      hint: lastError ? `Last error: ${lastError}` : "The relay connection dropped; retrying in the background.",
    };
  }
  return {
    label: "Bridge offline",
    tone: "offline",
    hint: lastError ? `Last error: ${lastError}` : "Start the bridge to publish a pairing QR code.",
  };
}

/** `dev_1a2b3c4d5e6f7890` -> `dev_1a2b…7890`. */
export function shortDeviceId(deviceId: string): string {
  const trimmed = deviceId.trim();
  if (trimmed.length <= 12) return trimmed;
  const head = trimmed.slice(0, 6);
  const tail = trimmed.slice(-4);
  return `${head}…${tail}`;
}

/** `session_ab12cd34…` -> the first 8 characters, as the relay logs them. */
export function shortSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  return trimmed.length <= 8 ? trimmed : trimmed.slice(0, 8);
}

export interface DetailRow {
  label: string;
  value: string;
  mono: boolean;
  tone: "neutral" | "good" | "warn";
}

export interface DetailRowInput {
  snapshot: BridgeSnapshot;
  relayUrl: string;
  displayName: string;
  codexDescription: string;
  now: number;
  trustedPhoneCount?: number;
}

/** The key/value rows under the connection banner. */
export function bridgeDetailRows(input: DetailRowInput): DetailRow[] {
  const snapshot = input.snapshot;
  const encrypted = snapshot.encrypted === true;
  const rows: DetailRow[] = [
    {
      label: "Session",
      value: shortSessionId(asTrimmedString(snapshot.sessionId) ?? ""),
      mono: true,
      tone: "neutral",
    },
    { label: "Relay", value: input.relayUrl, mono: true, tone: "neutral" },
    { label: "This Mac", value: input.displayName, mono: false, tone: "neutral" },
    {
      label: "Codex",
      value: input.codexDescription || "codex app-server",
      mono: true,
      tone: snapshot.codexLaunchState === "starting" ? "warn" : "neutral",
    },
    {
      label: "Encryption",
      value: encrypted ? "AES-256-GCM, keys derived per session" : "Waiting for a phone",
      mono: false,
      tone: encrypted ? "good" : "warn",
    },
  ];
  if (input.trustedPhoneCount !== undefined) {
    rows.push({
      label: "Trusted phones",
      value: input.trustedPhoneCount === 0 ? "None yet" : String(input.trustedPhoneCount),
      mono: false,
      tone: input.trustedPhoneCount === 0 ? "warn" : "good",
    });
  }
  return rows;
}

export interface PairingSummary {
  relay: string;
  sessionId: string;
  displayName: string;
  expiresInLabel: string;
  expired: boolean;
}

/** Reads the QR payload the phone scans, tolerating a missing/invalid payload. */
export function summarizePairingPayload(payloadText: string, now: number): PairingSummary | null {
  if (payloadText.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadText);
  } catch {
    return null;
  }
  if (!isJsonObject(parsed)) return null;
  const sessionId = asTrimmedString(parsed.sessionId) ?? "";
  if (!sessionId) return null;
  const relay = asTrimmedString(parsed.relay) ?? "";
  const displayName = asTrimmedString(parsed.displayName) ?? "Mac";
  const expiresAt = asNumber(parsed.expiresAt);
  if (expiresAt === null) {
    return { relay, sessionId, displayName, expiresInLabel: "no expiry", expired: false };
  }
  const remainingMs = expiresAt - now;
  if (remainingMs <= 0) return { relay, sessionId, displayName, expiresInLabel: "expired", expired: true };
  const minutes = Math.floor(remainingMs / 60_000);
  const seconds = Math.floor((remainingMs % 60_000) / 1000);
  return {
    relay,
    sessionId,
    displayName,
    expiresInLabel: minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`,
    expired: false,
  };
}

/** What made a thread, for the small source label on a sidebar row. */
export type ThreadAutomationSource = "scheduled" | "pullRequestFix";

export interface ThreadSummary {
  id: string;
  title: string;
  preview: string;
  cwd: string | null;
  updatedAt: number | null;
  updatedLabel: string;
  /** Set when the thread was started by a desktop automation, not the phone. */
  automationSource: ThreadAutomationSource | null;
  /** The checkout a managed worktree was cut from, so its rows group under it. */
  worktreeOriginPath: string | null;
  /** Set when this task was forked from another, so pins keep the family together. */
  parentThreadId?: string | null;
  /** The settings the Mac will use on the next turn, as the bridge attaches them. */
  runtimeSettings: JsonValue | null;
}

/**
 * Mirrors the iPhone app: a managed worktree groups under the checkout it came
 * from instead of showing up as a second project with the same name.
 */
export function threadProjectGroupPath(thread: ThreadSummary): string | null {
  return thread.worktreeOriginPath ?? thread.cwd;
}

/** The sidebar section a thread belongs to (`""` when no project is known). */
export function threadProjectGroupKey(thread: ThreadSummary): string {
  return threadProjectGroupPath(thread) ?? "";
}

/** `automation` / `pull_request_fix_automation` drive the row's source badge. */
export function threadAutomationSource(value: unknown): ThreadAutomationSource | null {
  if (typeof value !== "string") return null;
  switch (value.trim().toLowerCase()) {
    case "pull_request_fix_automation":
      return "pullRequestFix";
    case "automation":
      return "scheduled";
    default:
      return null;
  }
}

/** `thread/list` answers differ between app-server builds; accept both shapes. */
export function normalizeThreadList(value: JsonValue, now: number): ThreadSummary[] {
  if (!isJsonObject(value)) return [];
  const collection = Array.isArray(value.data) ? asArray(value.data) : asArray(value.threads);
  const summaries: ThreadSummary[] = [];
  for (const entry of collection) {
    if (!isJsonObject(entry)) continue;
    const id = asTrimmedString(entry.id) ?? "";
    if (!id) continue;
    const title = firstString(entry, ["title", "name"]) || "Untitled task";
    const preview = asTrimmedString(entry.preview) ?? "";
    const updatedAt = asNumber(entry.updatedAt);
    summaries.push({
      id,
      title,
      preview,
      cwd: firstString(entry, ["cwd"]) || null,
      updatedAt,
      updatedLabel: updatedAt === null ? "" : formatRelativeAge(updatedAt, now),
      automationSource: threadAutomationSource(firstString(entry, ["threadSource"])),
      worktreeOriginPath: firstString(entry, ["worktreeOriginPath"]) || null,
      parentThreadId: firstString(entry, ["parentThreadId", "forkedFromThreadId"]) || null,
      // A row without stored settings keeps whatever the composer already knows.
      runtimeSettings: isJsonObject(entry.runtimeSettings) ? entry.runtimeSettings : null,
    });
  }
  return summaries;
}

export interface ThreadMessageLine {
  id: string;
  role: string;
  text: string;
}

/** Pulls the readable text of a `thread/read` answer, best-effort. */
export function threadMessageLines(value: JsonValue, limit: number): ThreadMessageLine[] {
  if (!isJsonObject(value)) return [];
  const thread = isJsonObject(value.thread) ? value.thread : value;
  const turns = asArray(thread.turns);
  const lines: ThreadMessageLine[] = [];
  for (const turn of turns) {
    if (!isJsonObject(turn)) continue;
    for (const item of asArray(turn.items)) {
      if (!isJsonObject(item)) continue;
      const text = firstString(item, ["text", "message", "preview", "output_text"]);
      if (!text) continue;
      lines.push({
        id: asTrimmedString(item.id) ?? "",
        role: firstString(item, ["role", "type"]) || "assistant",
        text,
      });
    }
  }
  if (lines.length === 0) {
    const preview = firstString(thread, ["preview"]);
    if (preview) lines.push({ id: "", role: "assistant", text: preview });
  }
  if (limit <= 0) return [];
  return lines.length <= limit ? lines : lines.slice(lines.length - limit);
}

export interface AccountRow {
  label: string;
  value: string;
  tone: "neutral" | "good" | "warn";
}

/** Sanitized account status as the settings screen shows it. */
export function accountRows(value: JsonValue | null): AccountRow[] {
  if (!isJsonObject(value)) {
    return [{ label: "ChatGPT", value: "Not reported yet", tone: "neutral" }];
  }
  const status = asTrimmedString(value.status) ?? "not_logged_in";
  const label =
    status === "authenticated"
      ? "Signed in"
      : status === "pending_login"
        ? "Sign-in in progress"
        : status === "expired"
          ? "Session expired"
          : "Not signed in";
  const rows: AccountRow[] = [
    { label: "ChatGPT", value: label, tone: status === "authenticated" ? "good" : "warn" },
  ];
  const email = asTrimmedString(value.email);
  if (email) rows.push({ label: "Account", value: email, tone: "neutral" });
  const plan = asTrimmedString(value.planType);
  if (plan) rows.push({ label: "Plan", value: plan, tone: "neutral" });
  return rows;
}

/** Last N log lines, newest last, for the activity pane. */
export function recentLogLines(lines: string[], limit: number): string[] {
  if (limit <= 0) return [];
  return lines.length <= limit ? lines.slice() : lines.slice(lines.length - limit);
}

export function stampLogLine(message: string, now: number): string {
  return `${formatClock(now, { seconds: true })}  ${message}`;
}

/** Reads the turn id out of a `turn/start` result so a stop button can target it. */
export function readTurnId(value: JsonValue | undefined): string | null {
  if (!isJsonObject(value)) return null;
  const direct = value.turnId;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const turn = value.turn;
  if (isJsonObject(turn)) {
    const nested = turn.id;
    if (typeof nested === "string" && nested.trim()) return nested.trim();
  }
  return null;
}
