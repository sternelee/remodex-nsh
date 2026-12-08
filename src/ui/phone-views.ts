// Presentation helpers for the phone screens. Kept pure so the layout can be
// tested without a host: the screens only map these rows into views.

import type { ThreadMessage, ThreadModel } from "../client/thread-model";
import { parseProposedPlan, stripProposedPlan, type ProposedPlan } from "./phone-proposed-plan";
import { parseCodeComments, type CodeCommentFinding } from "./phone-code-comments";
import { visibleAnswerText } from "./phone-citations";
import { streamingMarkdownSafe } from "./phone-streaming";
import { messagePreview } from "../client/thread-model";
import { projectTimeline } from "../client/timeline";
import {
  compactActivityPreview,
  normalizedThinkingContent,
  parseThinkingDisclosure,
  type ThinkingDisclosure,
} from "./thinking";
import type { ThreadSummary } from "./state";
import {
  guardianStatusIsTerminal,
  guardianStatusTitle,
  type GuardianReview,
} from "./phone-guardian";
import { threadProjectGroupKey, threadProjectGroupPath } from "./state";

const KIND_LABELS: Record<string, string> = {
  chat: "CODEX",
  thinking: "THINKING",
  toolActivity: "TOOL",
  fileChange: "FILE",
  commandExecution: "COMMAND",
  plan: "PLAN",
  userInputPrompt: "NEEDS INPUT",
  autoApprovalReview: "APPROVAL",
  subagentAction: "SUBAGENT",
};

/**
 * How a row's body should be drawn. The runtime streams Markdown for replies and
 * plain text for prompts, so the screens pick a renderer per row instead of
 * guessing from the characters.
 */
export type PhoneRowFormat = "markdown" | "plain" | "code" | "diff";

export interface PhoneMessageRow {
  id: string;
  label: string;
  text: string;
  detail: string | null;
  format: PhoneRowFormat;
  streaming: boolean;
  failed: boolean;
  /** The file this row touched, when opening it from the phone makes sense. */
  path: string | null;
  /** The automatic approval review this row reports, when it is one. */
  review: GuardianReview | null;
  /** Reasoning split into its phase anchors, when the row is reasoning. */
  thinking: ThinkingDisclosure | null;
  /** One-line tool trace a reasoning row can show instead of its body. */
  activityPreview: string | null;
  /** The plan the runtime proposed in this row's body, when it proposed one. */
  plan: ProposedPlan | null;
  /** Review findings embedded in this row's prose, worst first. */
  findings: CodeCommentFinding[];
}

/** Whether a body already reads as a unified diff. */
export function looksLikePatch(text: string): boolean {
  return /^@@ /m.test(text) || /^(\+\+\+|---) /m.test(text);
}

/**
 * The renderer for one row, mirroring how the iOS client draws a turn: replies
 * are Markdown, prompts and reasoning are plain, command and tool output is
 * monospaced, and edited files show their patch.
 */
export function phoneRowFormat(message: ThreadMessage): PhoneRowFormat {
  if (message.kind === "commandExecution" || message.kind === "toolActivity") return "code";
  if (message.kind === "fileChange") return looksLikePatch(message.text) ? "diff" : "code";
  if (message.role === "assistant") return "markdown";
  return "plain";
}

/** The sentence a review row shows under its title. */
export function guardianRowDetail(review: GuardianReview): string {
  const parts: string[] = [];
  if (review.actionSummary) parts.push(review.actionSummary);
  if (review.rationale) parts.push(review.rationale);
  return parts.join(" · ");
}

/** Whether the row may offer the one-shot retry approval. */
export function guardianRowCanRetry(review: GuardianReview): boolean {
  return (
    review.status === "denied" &&
    !review.retryApproved &&
    !review.retryUnavailableReason
  );
}

/** The line under a settled review: why retry is gone, or that it was sent. */
export function guardianRowNote(review: GuardianReview): string | null {
  if (review.status !== "denied") return guardianStatusIsTerminal(review.status) ? null : null;
  if (review.retryApproved) return "Retry approval sent.";
  return review.retryUnavailableReason;
}

export const OUTPUT_TAIL_LINES = 4;
export const OUTPUT_TAIL_CHARS = 400;

/** The last few lines of streamed output, trimmed for a single detail line. */
export function outputTail(detail: string | null | undefined): string {
  const text = (detail ?? "").trim();
  if (!text) return "";
  const lines = text.split("\n");
  const tail = lines.slice(Math.max(0, lines.length - OUTPUT_TAIL_LINES)).join("\n");
  const clipped = tail.length > OUTPUT_TAIL_CHARS ? tail.slice(tail.length - OUTPUT_TAIL_CHARS) : tail;
  return lines.length > OUTPUT_TAIL_LINES || clipped !== tail ? `… ${clipped}` : clipped;
}

export function phoneMessageRows(messages: ThreadMessage[]): PhoneMessageRow[] {
  // The runtime sends rows in arrival order; the projection is what turns that
  // into something a reader can follow (prompt, activity, answer, files).
  return projectTimeline(messages).map((message) => {
    const label =
      message.role === "user" ? "YOU" : (KIND_LABELS[message.kind] ?? message.kind.toUpperCase());
    const details: string[] = [];
    if (message.command) details.push(message.command);
    if (typeof message.exitCode === "number") {
      details.push(message.exitCode === 0 ? "exit 0" : `exit ${message.exitCode}`);
    }
    if (message.filePath) details.push(message.filePath);
    if (message.toolName) details.push(message.toolName);
    if (message.subagentName) details.push(message.subagentName);
    // Streamed output arrives apart from the row's text; the tail is what a
    // reader needs on a phone, the whole buffer stays in the model.
    const output = outputTail(message.detail);
    if (output) details.push(output);
    // A plan arrives wrapped in its envelope; the card below carries it, so the
    // body would otherwise show the tags around it.
    // Metadata envelopes come out first: the citation block and the plan tag are
    // both wrapped around prose the reader wants, not prose itself.
    const visible = visibleAnswerText(message.text, { streaming: message.isStreaming });
    const plan = parseProposedPlan(visible);
    const review = parseCodeComments(plan ? stripProposedPlan(visible) : visible);
    // A streaming answer is mid-sentence by definition: its open markers are
    // closed here only for rendering, so nothing flashes raw and then collapses.
    const body = message.isStreaming ? streamingMarkdownSafe(review.text) : review.text;
    return {
      id: message.id,
      label: message.review ? guardianStatusTitle(message.review.status).toUpperCase() : label,
      text: body || (details.length || review.findings.length || plan ? "" : "…"),
      detail: details.length ? details.join(" · ") : null,
      format: phoneRowFormat(message),
      streaming: message.isStreaming,
      failed: typeof message.exitCode === "number" && message.exitCode !== 0,
      path: message.filePath?.trim() || null,
      review: message.review ?? null,
      thinking: message.kind === "thinking" ? parseThinkingDisclosure(message.text) : null,
      activityPreview:
        message.kind === "thinking"
          ? compactActivityPreview(normalizedThinkingContent(message.text))
          : null,
      plan,
      findings: review.findings,
    };
  });
}

export interface PhonePlanRow {
  index: number;
  text: string;
  status: string;
}

export function phonePlanRows(model: ThreadModel): PhonePlanRow[] {
  return model.planSteps().map((step, index) => ({ index: index + 1, text: step.step, status: step.status }));
}

export interface PhoneTaskRow {
  id: string;
  title: string;
  preview: string;
  updatedLabel: string;
  /** The section header the row belongs to, as the iPhone app groups them. */
  projectLabel: string;
  /** "Automation" / "PR fix" for rows a desktop automation started. */
  sourceLabel: string | null;
  /** Live activity from the bridge: "Running", "Needs approval", "Failed"… */
  activityLabel: string | null;
  /** The project checkout, so a fork can create its worktree from the right repo. */
  cwd: string | null;
}

const AUTOMATION_SOURCE_LABELS: Record<string, string> = {
  scheduled: "Automation",
  pullRequestFix: "PR fix",
};

/** The last path component, which is what a project section is named after. */
function projectLabelFor(thread: ThreadSummary): string {
  const groupPath = threadProjectGroupPath(thread);
  if (!groupPath) return "No project";
  const segments = groupPath.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? groupPath;
}

export function phoneTaskRows(
  threads: ThreadSummary[],
  query = "",
  activity?: (threadId: string) => string | null,
): PhoneTaskRow[] {
  const needle = query.trim().toLowerCase();
  return threads
    .filter((thread) => {
      if (!needle) return true;
      const title = (thread.title ?? "").toLowerCase();
      return title.includes(needle) || projectLabelFor(thread).toLowerCase().includes(needle);
    })
    .map((thread) => ({
      id: thread.id,
      title: thread.title?.trim() || "Untitled task",
      // The row's own preview comes from app-server; the cwd is the fallback the
      // iPhone app shows when a task has not said anything yet.
      preview: thread.preview?.trim() || messagePreview([]) || (thread.cwd ?? ""),
      updatedLabel: thread.updatedAt ? "" : "",
      projectLabel: projectLabelFor(thread),
      sourceLabel: thread.automationSource
        ? (AUTOMATION_SOURCE_LABELS[thread.automationSource] ?? null)
        : null,
      activityLabel: activity ? activity(thread.id) : null,
      cwd: thread.cwd ?? null,
    }));
}

export interface PhoneTaskGroup {
  /** The checkout the section stands for; managed worktrees fold into it. */
  groupPath: string;
  label: string;
  rows: PhoneTaskRow[];
}

/**
 * Sections the task list by project the way the iPhone sidebar does: a thread
 * cut from a Codex-managed worktree lands under the checkout it came from, so
 * one repo never shows up as two look-alike projects.
 */
export function phoneTaskGroups(
  threads: ThreadSummary[],
  query = "",
  activity?: (threadId: string) => string | null,
): PhoneTaskGroup[] {
  const groups = new Map<string, PhoneTaskGroup>();
  const rowIds = new Set(phoneTaskRows(threads, query).map((row) => row.id));
  for (const thread of threads) {
    if (!rowIds.has(thread.id)) continue;
    const groupPath = threadProjectGroupKey(thread);
    const existing = groups.get(groupPath);
    if (existing) {
      existing.rows.push(...phoneTaskRows([thread], "", activity));
      continue;
    }
    const [row] = phoneTaskRows([thread], "", activity);
    groups.set(groupPath, { groupPath, label: row.projectLabel, rows: [row] });
  }
  return [...groups.values()].sort((lhs, rhs) => lhs.label.localeCompare(rhs.label));
}

export function phoneStatusLine(model: ThreadModel): string {
  const messages = model.messages();
  const usage = model.usage();
  const suffix = usage ? ` · ${usage.tokensUsed.toLocaleString()}/${usage.tokenLimit.toLocaleString()} tokens` : "";
  const diffs = model.diffs().length;
  const diffSuffix = diffs ? ` · ${diffs} diff update${diffs === 1 ? "" : "s"}` : "";
  if (!messages.length) return `No messages yet.${suffix}`;
  if (model.pendingPrompt()) return `Codex is waiting for your answer.${suffix}`;
  if (model.isStreaming()) return `Codex is working…${suffix}`;
  return `${messages.length} message${messages.length === 1 ? "" : "s"}${suffix}${diffSuffix}`;
}

export function phoneSettingLabels(model: ThreadModel): Array<{ label: string; value: string }> {
  const thread = model.thread();
  return [
    { label: "Task", value: thread?.title?.trim() || thread?.id || "unknown" },
    { label: "Working directory", value: thread?.cwd || "not reported" },
    { label: "Plan", value: model.planSteps().length ? `${model.planSteps().length} steps` : "no plan" },
  ];
}
