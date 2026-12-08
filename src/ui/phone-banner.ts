// The in-app banner that announces a finished turn.
//
// The original app shows this banner when a run ends while the phone is in the
// foreground, and it is the reason a finish does not feel like it needs a
// notification: the banner can carry the action (open the task, or retry after a
// failure) while the system alert waits for when nobody is looking.

export type BannerTone = "success" | "warning" | "danger";

export interface FinishBanner {
  /** "Turn finished" / "Turn failed". */
  title: string;
  /** The task's title, or a neutral placeholder. */
  subtitle: string;
  /** Extra lines: the failure message, or what the run touched. */
  detailLines: string[];
  tone: BannerTone;
  threadId: string;
  /** Label for the button that opens the task, when it is worth offering. */
  actionLabel: string | null;
}

export interface FinishBannerInput {
  method: string;
  threadId: string;
  title: string | null;
  failureMessage: string | null;
  /** The task on screen; a banner for it needs no "open" action. */
  openThreadId: string | null;
}

/** The banner for a settled turn, or null when the method is not a finish. */
export function finishBanner(input: FinishBannerInput): FinishBanner | null {
  if (input.method !== "turn/completed" && input.method !== "turn/failed") return null;
  if (!input.threadId) return null;
  const failed = input.method === "turn/failed";
  const subtitle = input.title?.trim() || "Untitled task";
  const detail = failed ? (input.failureMessage?.trim() || "The run stopped before it finished.") : "";
  return {
    title: failed ? "Turn failed" : "Turn finished",
    subtitle,
    detailLines: detail ? [detail] : [],
    tone: failed ? "danger" : "success",
    threadId: input.threadId,
    actionLabel: input.threadId === input.openThreadId ? null : "Open task",
  };
}

/** The class pair a banner uses for its tint, so both branches stay in one place. */
export function bannerClasses(tone: BannerTone): { container: string; title: string } {
  const tint =
    tone === "danger"
      ? "border-destructive/40 bg-destructive/10"
      : tone === "warning"
        ? "border-amber-500/40 bg-amber-500/10"
        : "border-emerald-500/40 bg-emerald-500/10";
  return {
    container: `gap-1 rounded-(--radius) border ${tint} p-2`,
    title: tone === "danger" ? "text-xs font-medium text-destructive" : "text-xs font-medium text-foreground",
  };
}

/** One-line form for the log or a toast that has no room for two lines. */
export function bannerLine(banner: FinishBanner): string {
  const detail = banner.detailLines[0];
  return detail ? `${banner.title} · ${banner.subtitle} · ${detail}` : `${banner.title} · ${banner.subtitle}`;
}
