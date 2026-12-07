// The runtime permission picker the iPhone app puts next to the model picker.
//
// Codex has shipped two spellings for this over time: modern `approvalPolicy`
// enums (`on-request` / `never`) plus an approvals reviewer, and the older
// kebab-case sandbox enum (`workspace-write` / `danger-full-access`). The
// original sends both so an older or newer Mac accepts the same choice
// (`CodexAccessMode.swift`, `RuntimeAccessConfiguration`); this mirrors it.

import { asTrimmedString, isJsonObject } from "../core/json";
import type { JsonObject, JsonValue } from "../core/json";

export type PhoneAccessMode = "on-request" | "auto-review" | "full-access";

export interface PhoneAccessModeOption {
  value: PhoneAccessMode;
  label: string;
  detail: string;
}

/** Labels and subtitles copied from `CodexAccessMode.pickerTitle/pickerSubtitle`. */
export const ACCESS_MODE_OPTIONS: PhoneAccessModeOption[] = [
  {
    value: "on-request",
    label: "Ask for approval",
    detail: "Always ask to edit external files and use the internet",
  },
  {
    value: "auto-review",
    label: "Approve for me",
    detail: "Only ask for actions detected as potentially unsafe",
  },
  {
    value: "full-access",
    label: "Full access",
    detail: "Full computer access (elevated risk)",
  },
];

export function accessModeLabel(mode: PhoneAccessMode): string {
  return ACCESS_MODE_OPTIONS.find((option) => option.value === mode)?.label ?? "Ask for approval";
}

const WORKSPACE_WRITE_POLICY: JsonValue = { type: "workspaceWrite", networkAccess: true };
const FULL_ACCESS_POLICY: JsonValue = { type: "dangerFullAccess" };

/** The `thread/settings/update` fields one access mode stands for. */
export function accessModePatch(mode: PhoneAccessMode): {
  approvalPolicy: string;
  approvalsReviewer: string;
  sandboxPolicy: JsonValue;
} {
  if (mode === "full-access") {
    return {
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandboxPolicy: FULL_ACCESS_POLICY,
    };
  }
  return {
    // `auto-review` keeps the same policy and only changes who reviews it.
    approvalPolicy: "on-request",
    approvalsReviewer: mode === "auto-review" ? "auto_review" : "user",
    sandboxPolicy: WORKSPACE_WRITE_POLICY,
  };
}

const SANDBOX_TYPE_KEYS = ["sandboxPolicy", "sandbox", "sandboxMode", "sandbox_mode"] as const;

function sandboxType(settings: Record<string, JsonValue>): string {
  for (const key of SANDBOX_TYPE_KEYS) {
    const value = settings[key];
    const name = isJsonObject(value)
      ? asTrimmedString(value.type)
      : asTrimmedString(value);
    if (name) return name;
  }
  return "";
}

function reviewerOf(settings: Record<string, JsonValue>): string {
  return (
    asTrimmedString(settings.approvalsReviewer) ||
    asTrimmedString(settings.approvals_reviewer) ||
    ""
  );
}

/**
 * Reads the mode back out of a thread row's settings. The sandbox decides
 * whether access is full; the reviewer then separates "ask" from "approve for
 * me", and a thread saved before reviewers existed reads as "ask".
 */
export function accessModeFromSettings(settings: JsonValue): PhoneAccessMode | null {
  if (!isJsonObject(settings)) return null;
  const type = sandboxType(settings);
  const reviewer = reviewerOf(settings);
  if (/danger.?full.?access/i.test(type)) return "full-access";
  if (/workspace.?write/i.test(type) || /read.?only/i.test(type)) {
    return /auto.?review|guardian/i.test(reviewer) ? "auto-review" : "on-request";
  }
  const approval = asTrimmedString(settings.approvalPolicy) || asTrimmedString(settings.approval_policy);
  if (/^never$/i.test(approval)) return "full-access";
  if (approval) return /auto.?review|guardian/i.test(reviewer) ? "auto-review" : "on-request";
  return null;
}

/**
 * The parameter shapes to try, in order, for one access mode — the same ladder
 * `CodexService+RuntimeConfig.sendRequestWithSandboxFallback` walks: each
 * sandbox spelling, then each reviewer, then each approval policy. A Mac that
 * predates the reviewer (or the modern sandbox object) rejects the unknown field
 * and the next attempt goes through.
 */
export function accessModeAttempts(mode: PhoneAccessMode): JsonObject[] {
  const patch = accessModePatch(mode);
  const sandboxes: JsonObject[] =
    mode === "full-access"
      ? [{ sandbox: "danger-full-access" }, { sandboxPolicy: FULL_ACCESS_POLICY }]
      : [{ sandbox: "workspace-write" }, { sandboxPolicy: WORKSPACE_WRITE_POLICY }];
  const reviewers: string[] =
    mode === "auto-review" ? [patch.approvalsReviewer, ""] : [patch.approvalsReviewer, ""];
  const attempts: JsonObject[] = [];
  for (const sandbox of sandboxes) {
    for (const reviewer of reviewers) {
      const attempt: JsonObject = { ...sandbox, approvalPolicy: patch.approvalPolicy };
      if (reviewer) attempt.approvalsReviewer = reviewer;
      attempts.push(attempt);
    }
  }
  return attempts;
}

/**
 * Codes worth retrying on: Codex's own `invalid params` / `invalid request`, and
 * the bridge's internal envelope (`-32000`), because the bridge re-wraps an
 * app-server field rejection instead of passing the original code through.
 */
const FIELD_REJECTION_CODES = [-32600, -32602, -32000];

/** A JSON-RPC rejection that names a field, so the next spelling is worth trying. */
export function namesField(error: unknown, field: "sandbox" | "approvalPolicy" | "approvalsReviewer"): boolean {
  const record = isJsonObject(error) ? error : null;
  const code = typeof record?.code === "number" ? record.code : null;
  if (code !== null && !FIELD_REJECTION_CODES.includes(code)) return false;
  const message = (
    (isJsonObject(record) ? asTrimmedString(record.message) : "") ||
    (error instanceof Error ? error.message : "")
  ).toLowerCase();
  if (!message) return false;
  // `thread not found` is the Mac's answer to a stale id, not to a field.
  if (message.includes("thread not found") || message.includes("unknown thread")) return false;
  const namesSandbox = message.includes("sandboxpolicy") || message.includes("sandbox_policy") || message.includes("sandbox");
  const namesPolicy =
    message.includes("approvalpolicy") ||
    message.includes("approval_policy") ||
    message.includes("onrequest") ||
    message.includes("on-request");
  const namesReviewer =
    message.includes("approvalsreviewer") ||
    message.includes("approvals_reviewer") ||
    message.includes("auto_review") ||
    message.includes("guardian_subagent");
  if (field === "sandbox") {
    return namesSandbox && (message.includes("invalid") || message.includes("unsupported") || message.includes("unknown field") || message.includes("unexpected field") || message.includes("unrecognized field") || message.includes("failed to parse"));
  }
  if (field === "approvalPolicy") return namesPolicy;
  return namesReviewer;
}
