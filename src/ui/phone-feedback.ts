// FILE: phone-feedback.ts
// Purpose: The bug report the original mails to the developer: what error, in which task,
//          with the home folder and long ids stripped so it is safe to send.
// Layer: UI model
// Exports: SUPPORT_EMAIL, FEEDBACK_SUBJECT, redactedThreadId, sanitizeFeedbackError,
//          feedbackBody, feedbackMailtoUrl
// Depends on: nothing

/** The address the original puts in the mailto, and the one this build uses. */
export const SUPPORT_EMAIL = "emandipietro@gmail.com";
export const FEEDBACK_SUBJECT = "Share Feedback on Remodex with the Developer";

/** A full thread id is a bearer-like handle, so a report carries a stub of it. */
export function redactedThreadId(threadId: string | null | undefined): string | null {
  const trimmed = (threadId ?? "").trim();
  if (trimmed.length <= 12) return null;
  return `${trimmed.slice(0, 8)}...${trimmed.slice(-4)}`;
}

/** One line per non-empty source line, no home folder, capped at 600 characters. */
export function sanitizeFeedbackError(message: string, homeDir = ""): string {
  const collapsed = message
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
  const withoutHome = homeDir ? collapsed.split(homeDir).join("~") : collapsed;
  return withoutHome.slice(0, 600);
}

export interface FeedbackContext {
  errorMessage: string | null | undefined;
  threadId?: string | null;
  connected?: boolean | null;
  /** Something like "Remodex 4.0.0 (iPhone)". */
  appLabel: string;
  cliVersion?: string | null;
  homeDir?: string;
  /** Milliseconds; the report stamps itself in ISO 8601. */
  now: number;
}

/**
 * The body only exists when there is an error to report: a blank report tells the
 * developer nothing, and the original sends none in that case.
 */
export function feedbackBody(context: FeedbackContext): string | null {
  const error = sanitizeFeedbackError(context.errorMessage ?? "", context.homeDir ?? "");
  if (!error) return null;
  const lines = [
    "I hit this Remodex error:",
    "",
    "Error:",
    error,
    "",
    "Context:",
    `- Time: ${new Date(context.now).toISOString()}`,
  ];
  const thread = redactedThreadId(context.threadId ?? null);
  if (thread) lines.push(`- Thread: ${thread}`);
  if (context.connected === true || context.connected === false) {
    lines.push(`- Connected: ${context.connected ? "yes" : "no"}`);
  }
  lines.push(`- App: ${context.appLabel}`);
  const cli = (context.cliVersion ?? "").trim();
  if (cli) lines.push(`- Remodex CLI: ${cli.slice(0, 40)}`);
  lines.push("");
  lines.push("Notes:");
  lines.push("Write what caused this issue for a better understanding of the bug:");
  return lines.join("\n");
}

/** `mailto:` with the subject and, when there is an error, the prefilled body. */
export function feedbackMailtoUrl(context: FeedbackContext): string {
  const subject = encodeURIComponent(FEEDBACK_SUBJECT);
  const body = feedbackBody(context);
  const query = body ? `subject=${subject}&body=${encodeURIComponent(body)}` : `subject=${subject}`;
  return `mailto:${SUPPORT_EMAIL}?${query}`;
}
