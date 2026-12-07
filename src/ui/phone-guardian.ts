// Automatic approval reviews and the narrow "approve this retry" path.
//
// The runtime can hand an action to a guardian reviewer instead of asking the
// user, then report `item/autoApprovalReview` with the outcome. A denied review
// is retryable exactly once and only while the live session still holds the
// one-shot token, so this module keeps the token, expires it, and never pretends
// a retry is available after a reconnect.

import type { JsonObject, JsonValue } from "../core/json";
import { asObject, asTrimmedString } from "../core/json";

export type GuardianReviewStatus =
  | "inProgress"
  | "approved"
  | "denied"
  | "timedOut"
  | "aborted"
  | "unknown";

export const GUARDIAN_RETRY_TOKEN_LIFETIME_MS = 15 * 60 * 1000;
export const GUARDIAN_RETRY_TOKEN_LIMIT = 10;
export const GUARDIAN_RETRY_LIVE_SESSION_REASON =
  "Retry approvals are available only during the live session.";
export const GUARDIAN_RETRY_EXPIRED_REASON =
  "This retry is no longer available. Wait for Codex to request the action again.";
export const GUARDIAN_RETRY_SUBMITTED_REASON = "Retry approval submitted. Check Codex before trying again.";
export const GUARDIAN_RETRY_UNREACHABLE_REASON =
  "Retry approval may not have reached Codex. Check Codex before trying again.";
export const GUARDIAN_RETRY_DESKTOP_REASON = "Approve this retry in Codex Desktop.";
export const GUARDIAN_RETRY_UNSAFE_REASON = "This action cannot be retried safely here. Approve it in Codex.";

export interface GuardianReview {
  threadId: string;
  reviewId: string;
  turnId: string;
  targetItemId: string | null;
  status: GuardianReviewStatus;
  startedAtMs: number;
  completedAtMs: number | null;
  riskLevel: string | null;
  userAuthorization: string | null;
  rationale: string | null;
  decisionSource: string | null;
  actionSummary: string;
  /** The raw action being reviewed, kept so a denied review can replay it. */
  action: JsonValue | undefined;
  /** The one-shot `event` the retry request needs, when this session holds it. */
  retryEvent: JsonObject | null;
  retryApproved: boolean;
  retryUnavailableReason: string | null;
  unavailableReason: string | null;
}

export interface GuardianRetryToken {
  event: JsonObject;
  expiresAt: number;
}

export function guardianStatus(raw: unknown): GuardianReviewStatus {
  const text = asTrimmedString(raw);
  switch (text) {
    case "inProgress":
    case "approved":
    case "denied":
    case "timedOut":
    case "aborted":
      return text;
    default:
      return "unknown";
  }
}

export function guardianStatusTitle(status: GuardianReviewStatus): string {
  switch (status) {
    case "inProgress":
      return "Reviewing approval";
    case "approved":
      return "Approved automatically";
    case "denied":
      return "Approval denied";
    case "timedOut":
      return "Approval review timed out";
    case "aborted":
      return "Approval review stopped";
    case "unknown":
      return "Approval review updated";
  }
}

export function guardianStatusIsTerminal(status: GuardianReviewStatus): boolean {
  return status !== "inProgress";
}

/** The label a row shows: the action being reviewed, like the original does. */
export function guardianActionSummary(action: JsonValue | undefined): string {
  const record = asObject(action);
  if (!record) return "Requested action";
  const type = asTrimmedString(record.type);
  switch (type) {
    case "command":
      return asTrimmedString(record.command) || "Run command";
    case "execve": {
      const program = asTrimmedString(record.program) || "Run command";
      const argv = Array.isArray(record.argv)
        ? record.argv.map((value) => asTrimmedString(value)).filter((value): value is string => Boolean(value))
        : [];
      return argv.length ? argv.map(shellQuote).join(" ") : shellQuote(program);
    }
    case "applyPatch": {
      const files = Array.isArray(record.files)
        ? record.files.map((value) => asTrimmedString(value)).filter((value): value is string => Boolean(value))
        : [];
      if (!files.length) return "Apply file changes";
      return files.length === 1 ? `Edit ${files[0]}` : `Edit ${files.length} files: ${files.join(", ")}`;
    }
    case "networkAccess": {
      const host = asTrimmedString(record.host) || asTrimmedString(record.target);
      const port = typeof record.port === "number" ? String(record.port) : "";
      const target = [host, port].filter(Boolean).join(":");
      return target ? `Access ${target}` : "Access the network";
    }
    case "mcpToolCall": {
      const server = asTrimmedString(record.server);
      const tool = asTrimmedString(record.toolTitle) || asTrimmedString(record.toolName);
      const joined = [server, tool].filter(Boolean).join(".");
      return joined || "Call a tool";
    }
    case "requestPermissions":
      return asTrimmedString(record.reason) || permissionSummary(record.permissions);
    default:
      return "Requested action";
  }
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function permissionSummary(value: JsonValue | undefined): string {
  const record = asObject(value);
  if (!record) return "Request additional permissions";
  const requested: string[] = [];
  if (record.network !== undefined && record.network !== null) requested.push("network");
  if (record.fileSystem !== undefined && record.fileSystem !== null) requested.push("file access");
  if (!requested.length) return "Request additional permissions";
  return `Request ${requested.join(" and ")}`;
}

function timestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  return 0;
}

/** Reads an `item/autoApprovalReview` notification; a malformed payload is dropped. */
export function guardianReviewFrom(params: JsonObject | undefined): GuardianReview | null {
  const record = params ?? {};
  const threadId = asTrimmedString(record.threadId);
  const reviewId = asTrimmedString(record.reviewId);
  const turnId = asTrimmedString(record.turnId);
  // The runtime nests the review state under `review`; a few builds put the
  // same fields on the params themselves, so both spellings are accepted.
  const decoded = asObject(record.review);
  // The original refuses a review without an action: the retry needs it.
  if (!threadId || !reviewId || !turnId || record.action === undefined) return null;
  const statusText = (decoded ? decoded.status : record.status) ?? record.status;
  const status = guardianStatus(statusText);
  if (status === "unknown" && !asTrimmedString(statusText)) return null;
  const desktopMirror = record.remodexDesktopIpcMirror === true;
  const retryUnsupported = record.remodexGuardianRetrySupported === false;
  const action = record.action;
  const review: GuardianReview = {
    threadId,
    reviewId,
    turnId,
    targetItemId: asTrimmedString(record.targetItemId) || null,
    status,
    startedAtMs: timestamp(record.startedAtMs),
    completedAtMs: record.completedAtMs === undefined ? null : timestamp(record.completedAtMs),
    riskLevel: asTrimmedString(decoded?.riskLevel ?? record.riskLevel) || null,
    userAuthorization: asTrimmedString(decoded?.userAuthorization ?? record.userAuthorization) || null,
    rationale: asTrimmedString(decoded?.rationale ?? record.rationale) || null,
    decisionSource: asTrimmedString(record.decisionSource) || null,
    actionSummary: guardianActionSummary(action),
    action,
    retryEvent: null,
    retryApproved: false,
    retryUnavailableReason: null,
    unavailableReason: null,
  };
  if (retryUnsupported || desktopMirror) {
    review.retryUnavailableReason = GUARDIAN_RETRY_DESKTOP_REASON;
  } else if (status === "denied" && !coreDeniedEvent(deniedEventInput(review))) {
    review.retryUnavailableReason = GUARDIAN_RETRY_UNSAFE_REASON;
  }
  return review;
}

function deniedEventInput(review: GuardianReview): DeniedEventInput {
  return {
    reviewId: review.reviewId,
    turnId: review.turnId,
    action: review.action,
    startedAtMs: review.startedAtMs,
    completedAtMs: review.completedAtMs,
    targetItemId: review.targetItemId,
    riskLevel: review.riskLevel,
    userAuthorization: review.userAuthorization,
    rationale: review.rationale,
    decisionSource: review.decisionSource,
  };
}

interface DeniedEventInput {
  reviewId: string;
  turnId: string;
  action: JsonValue | undefined;
  startedAtMs: number;
  completedAtMs: number | null;
  targetItemId: string | null;
  riskLevel: string | null;
  userAuthorization: string | null;
  rationale: string | null;
  decisionSource: string | null;
}

/**
 * The canonical denied event the retry request replays. Anything the runtime
 * would not accept verbatim is refused rather than half-sent.
 */
export function coreDeniedEvent(input: DeniedEventInput): JsonObject | null {
  const action = coreActionValue(input.action);
  if (!action) return null;
  const event: JsonObject = {
    id: input.reviewId,
    turn_id: input.turnId,
    started_at_ms: input.startedAtMs,
    status: "denied",
    action,
  };
  if (input.completedAtMs !== null) event.completed_at_ms = input.completedAtMs;
  if (input.targetItemId) event.target_item_id = input.targetItemId;
  if (input.riskLevel) event.risk_level = input.riskLevel;
  if (input.userAuthorization) event.user_authorization = input.userAuthorization;
  if (input.rationale) event.rationale = input.rationale;
  if (input.decisionSource) event.decision_source = coreIdentifier(input.decisionSource);
  return event;
}

function coreIdentifier(value: string): string {
  let result = "";
  for (const character of value) {
    if (character === character.toUpperCase() && character !== character.toLowerCase()) {
      if (result && !result.endsWith("_")) result += "_";
      result += character.toLowerCase();
    } else {
      result += character;
    }
  }
  return result;
}

function coreActionValue(value: JsonValue | undefined): JsonObject | null {
  const record = asObject(value);
  if (!record) return null;
  const type = asTrimmedString(record.type);
  switch (type) {
    case "command": {
      const source = asTrimmedString(record.source);
      const command = asTrimmedString(record.command);
      const cwd = asTrimmedString(record.cwd);
      if (!source || !command || !cwd) return null;
      return { type: "command", source: coreIdentifier(source), command, cwd };
    }
    case "execve": {
      const source = asTrimmedString(record.source);
      const program = asTrimmedString(record.program);
      const argv = Array.isArray(record.argv) ? record.argv.map((entry) => asTrimmedString(entry)) : [];
      const cwd = asTrimmedString(record.cwd);
      if (!source || !program || !argv.length || argv.some((entry) => !entry) || !cwd) return null;
      return { type: "execve", source: coreIdentifier(source), program, argv: argv as JsonValue[], cwd };
    }
    case "applyPatch": {
      const cwd = asTrimmedString(record.cwd);
      const files = Array.isArray(record.files) ? record.files.map((entry) => asTrimmedString(entry)) : [];
      if (!cwd || !files.length || files.some((entry) => !entry)) return null;
      return { type: "apply_patch", cwd, files: files as JsonValue[] };
    }
    case "networkAccess": {
      const target = asTrimmedString(record.target);
      const host = asTrimmedString(record.host);
      const protocol = asTrimmedString(record.protocol);
      const port = typeof record.port === "number" ? record.port : null;
      if (!target || !host || !protocol || port === null) return null;
      return { type: "network_access", target, host, protocol: coreIdentifier(protocol), port };
    }
    case "mcpToolCall": {
      const server = asTrimmedString(record.server);
      const toolName = asTrimmedString(record.toolName);
      if (!server || !toolName) return null;
      const result: JsonObject = { type: "mcp_tool_call", server, tool_name: toolName };
      for (const [from, to] of [
        ["connectorId", "connector_id"],
        ["connectorName", "connector_name"],
        ["toolTitle", "tool_title"],
      ] as const) {
        const entry = record[from];
        if (typeof entry === "string") result[to] = entry;
        else if (entry === null) result[to] = null;
      }
      return result;
    }
    case "requestPermissions": {
      const permissions = corePermissions(record.permissions);
      if (!permissions) return null;
      const result: JsonObject = { type: "request_permissions", permissions };
      const reason = asTrimmedString(record.reason);
      if (reason) result.reason = reason;
      return result;
    }
    default:
      return null;
  }
}

function corePermissions(value: JsonValue | undefined): JsonObject | null {
  const record = asObject(value);
  if (!record) return null;
  const result: JsonObject = {};
  if (record.network !== undefined) result.network = record.network;
  if (record.fileSystem !== undefined) {
    const fileSystem = coreFileSystem(record.fileSystem);
    if (!fileSystem) return null;
    result.file_system = fileSystem;
  }
  return result;
}

function coreFileSystem(value: JsonValue): JsonValue | null {
  if (value === null) return null;
  const record = asObject(value);
  if (!record) return null;
  const globDepth = record.globScanMaxDepth;
  const entries = record.entries;
  if (entries !== undefined && entries !== null) {
    if (!Array.isArray(entries)) return null;
    const canonical: JsonObject = { entries };
    if (globDepth !== undefined && globDepth !== null) canonical.glob_scan_max_depth = globDepth as JsonValue;
    return canonical;
  }
  if (globDepth !== undefined && globDepth !== null) {
    const collected: JsonValue[] = [];
    for (const [key, access] of [
      ["read", "read"],
      ["write", "write"],
    ] as const) {
      const paths = record[key];
      if (paths === undefined || paths === null) continue;
      if (!Array.isArray(paths)) return null;
      for (const path of paths) {
        const text = asTrimmedString(path);
        if (!text) return null;
        collected.push({ path: { type: "path", path: text }, access });
      }
    }
    return { entries: collected, glob_scan_max_depth: globDepth as JsonValue };
  }
  const legacy: JsonObject = {};
  for (const key of ["read", "write"] as const) {
    const paths = record[key];
    if (paths === undefined || paths === null) continue;
    if (!Array.isArray(paths) || paths.some((path) => !asTrimmedString(path))) return null;
    legacy[key] = paths;
  }
  return legacy;
}

/**
 * Keeps retry tokens: only a live denied review with a canonical event earns
 * one, a replayed event earns nothing, and old tokens are dropped first so the
 * map cannot grow without bound.
 */
export class GuardianRetryTokens {
  private readonly tokens = new Map<string, GuardianRetryToken>();
  private readonly limit: number;
  private readonly lifetimeMs: number;
  private readonly now: () => number;

  constructor(limit = GUARDIAN_RETRY_TOKEN_LIMIT, lifetimeMs = GUARDIAN_RETRY_TOKEN_LIFETIME_MS, now: () => number = () => Date.now()) {
    this.limit = limit;
    this.lifetimeMs = lifetimeMs;
    this.now = now;
  }

  private key(threadId: string, reviewId: string): string {
    return `${threadId}\u0000${reviewId}`;
  }

  /** Stores a token for a fresh denied review; a replay stores nothing. */
  store(review: GuardianReview, replayed = false): GuardianReview {
    if (replayed || review.status !== "denied" || review.retryUnavailableReason || review.retryApproved) {
      return this.withMissingReason(review);
    }
    const event = coreDeniedEvent(deniedEventInput(review));
    if (!event) return this.withMissingReason(review);
    const now = this.now();
    for (const [key, token] of [...this.tokens]) {
      if (token.expiresAt <= now) this.tokens.delete(key);
    }
    this.tokens.set(this.key(review.threadId, review.reviewId), {
      event,
      expiresAt: now + this.lifetimeMs,
    });
    while (this.tokens.size > this.limit) {
      const oldest = this.tokens.keys().next();
      if (oldest.done) break;
      this.tokens.delete(oldest.value);
    }
    return { ...review, retryEvent: event, retryUnavailableReason: null };
  }

  /** A denied review without a token must say why so a dead retry is not offered. */
  withMissingReason(review: GuardianReview): GuardianReview {
    if (review.status !== "denied" || review.retryApproved || review.retryUnavailableReason) return review;
    const token = this.tokens.get(this.key(review.threadId, review.reviewId));
    if (token) return review;
    return { ...review, retryUnavailableReason: GUARDIAN_RETRY_LIVE_SESSION_REASON };
  }

  /** Removes and returns the token, so an approve can only be spent once. */
  take(threadId: string, reviewId: string): GuardianRetryToken | null {
    const key = this.key(threadId, reviewId);
    const token = this.tokens.get(key) ?? null;
    this.tokens.delete(key);
    return token;
  }

  size(): number {
    return this.tokens.size;
  }
}

/** `thread/approveGuardianDeniedAction` carries the thread and the one-shot event. */
export function guardianRetryParams(threadId: string, event: JsonObject): JsonObject {
  return { threadId, event };
}
