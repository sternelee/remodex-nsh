// When a finished turn should become a system notification.
//
// The original app posts an alert for a run that settles while the user is
// looking at something else, and keeps a badge for the ones they have not
// opened. The rules live here so they can be tested without a live link, and so
// the phone never alerts for the task already on screen.

export interface CompletionAlertInput {
  /** The notification the Mac pushed: `turn/completed` or `turn/failed`. */
  method: string;
  /** The task that settled, from the notification params. */
  threadId: string;
  /** The task the user has open, if any. */
  openThreadId: string | null;
  /** Its title, when the phone knows it. */
  title?: string | null;
  /** The failure message the Mac attached, if any. */
  failureMessage?: string | null;
}

export interface CompletionAlert {
  /** Stable per task, so a second finish replaces the first alert. */
  id: string;
  title: string;
  body: string;
}

/** The alert for a settled turn, or `null` when it must stay silent. */
export function completionAlert(input: CompletionAlertInput): CompletionAlert | null {
  const threadId = input.threadId.trim();
  if (!threadId) return null;
  if (input.openThreadId && input.openThreadId === threadId) return null;
  const failed = input.method === "turn/failed";
  if (!failed && input.method !== "turn/completed") return null;
  const title = input.title?.trim() || "Codex task";
  const message = input.failureMessage?.trim() || "";
  return {
    id: `turn-${threadId}`,
    title,
    body: failed ? message || "Run failed" : "Response ready",
  };
}

/** The badge after `unread` finishes: never negative, and capped like iOS. */
export function badgeAfterFinish(unread: number): number {
  if (!Number.isFinite(unread) || unread <= 0) return 0;
  return Math.min(Math.floor(unread), 99);
}

/** `""` when every alert can be dropped, else the id of the one to close. */
export function alertToClose(threadId: string | null | undefined): string {
  const trimmed = (threadId ?? "").trim();
  return trimmed ? `turn-${trimmed}` : "";
}

/** The failure text the Mac attaches to `turn/failed`, if it sent one. */
export function failureMessageOf(params: Record<string, unknown>): string | null {
  for (const key of ["message", "error", "errorMessage", "reason"]) {
    const value = params[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (value && typeof value === "object") {
      const nested = (value as Record<string, unknown>).message;
      if (typeof nested === "string" && nested.trim()) return nested.trim();
    }
  }
  return null;
}
