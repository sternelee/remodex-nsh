// Presentation helpers for the phone screens. Kept pure so the layout can be
// tested without a host: the screens only map these rows into views.

import type { ThreadMessage, ThreadModel, ThreadSummary } from "../client/thread-model";
import { messagePreview } from "../client/thread-model";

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

export interface PhoneMessageRow {
  id: string;
  label: string;
  text: string;
  detail: string | null;
  streaming: boolean;
  failed: boolean;
}

export function phoneMessageRows(messages: ThreadMessage[]): PhoneMessageRow[] {
  return messages.map((message) => {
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
    return {
      id: message.id,
      label,
      text: message.text || (details.length ? "" : "…"),
      detail: details.length ? details.join(" · ") : null,
      streaming: message.isStreaming,
      failed: typeof message.exitCode === "number" && message.exitCode !== 0,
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
}

export function phoneTaskRows(threads: ThreadSummary[], query = ""): PhoneTaskRow[] {
  const needle = query.trim().toLowerCase();
  return threads
    .filter((thread) => {
      if (!needle) return true;
      const title = (thread.title ?? "").toLowerCase();
      return title.includes(needle);
    })
    .map((thread) => ({
      id: thread.id,
      title: thread.title?.trim() || "Untitled task",
      preview: messagePreview([]) || (thread.cwd ?? ""),
      updatedLabel: thread.updatedAt ? "" : "",
    }));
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
