// Appearance preferences for the phone's timeline.
//
// The iPhone app lets you pick a font style and a message-bubble colour. Fonts
// are not available here (nsh has no dynamic font family), so the phone offers
// the part that is: how large the text is, and how a message row is tinted.
// Both are pure functions over the row's tailwind classes so the preference can
// be tested without rendering anything.

export type PhoneTextScale = "compact" | "default" | "large";
export type PhoneBubbleTone = "muted" | "sky" | "violet" | "amber" | "rose";

export interface PhoneAppearance {
  textScale: PhoneTextScale;
  bubble: PhoneBubbleTone;
}

export interface AppearanceOption<T extends string> {
  value: T;
  label: string;
}

export const TEXT_SCALE_OPTIONS: AppearanceOption<PhoneTextScale>[] = [
  { value: "compact", label: "Compact" },
  { value: "default", label: "Default" },
  { value: "large", label: "Large" },
];

export const BUBBLE_TONE_OPTIONS: AppearanceOption<PhoneBubbleTone>[] = [
  { value: "muted", label: "Neutral" },
  { value: "sky", label: "Sky" },
  { value: "violet", label: "Violet" },
  { value: "amber", label: "Amber" },
  { value: "rose", label: "Rose" },
];

export function defaultPhoneAppearance(): PhoneAppearance {
  return { textScale: "default", bubble: "muted" };
}

export function isPhoneTextScale(value: unknown): value is PhoneTextScale {
  return value === "compact" || value === "default" || value === "large";
}

export function isPhoneBubbleTone(value: unknown): value is PhoneBubbleTone {
  return value === "muted" || value === "sky" || value === "violet" || value === "amber" || value === "rose";
}

/** The class a message row's body text uses at this scale. */
export function messageTextClass(scale: PhoneTextScale, base = "text-foreground"): string {
  const size = scale === "compact" ? "text-[11px]" : scale === "large" ? "text-sm" : "text-xs";
  return `${size} ${base}`;
}

/** The class a message row's container uses for the chosen tint. */
export function messageRowClass(tone: PhoneBubbleTone): string {
  const tint =
    tone === "sky"
      ? "bg-sky-500/10"
      : tone === "violet"
        ? "bg-violet-500/10"
        : tone === "amber"
          ? "bg-amber-500/10"
          : tone === "rose"
            ? "bg-rose-500/10"
            : "bg-muted";
  return `gap-0.5 rounded-(--radius) ${tint} p-2`;
}

/** Reads a stored appearance, filling in anything missing or out of range. */
export function normalizeAppearance(value: unknown): PhoneAppearance {
  const base = defaultPhoneAppearance();
  if (!value || typeof value !== "object" || Array.isArray(value)) return base;
  const record = value as { textScale?: unknown; bubble?: unknown };
  return {
    textScale: isPhoneTextScale(record.textScale) ? record.textScale : base.textScale,
    bubble: isPhoneBubbleTone(record.bubble) ? record.bubble : base.bubble,
  };
}

/** A one-line summary for the settings row. */
export function appearanceSummary(appearance: PhoneAppearance): string {
  const scale = TEXT_SCALE_OPTIONS.find((option) => option.value === appearance.textScale)?.label ?? "Default";
  const tone = BUBBLE_TONE_OPTIONS.find((option) => option.value === appearance.bubble)?.label ?? "Neutral";
  return `${scale} text, ${tone.toLowerCase()} rows`;
}
