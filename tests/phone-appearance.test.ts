import { expect, test } from "nsh/test";
import {
  BUBBLE_TONE_OPTIONS,
  TEXT_SCALE_OPTIONS,
  appearanceSummary,
  defaultPhoneAppearance,
  isPhoneBubbleTone,
  isPhoneTextScale,
  messageRowClass,
  messageTextClass,
  normalizeAppearance,
} from "../src/ui/phone-appearance";

test("the default appearance leaves the timeline untouched", () => {
  const appearance = defaultPhoneAppearance();
  expect(appearance.textScale).toBe("default");
  expect(appearance.bubble).toBe("muted");
  // The default classes are the ones the rows used before the preference existed.
  expect(messageTextClass(appearance.textScale)).toBe("text-xs text-foreground");
  expect(messageRowClass(appearance.bubble)).toBe("gap-0.5 rounded-(--radius) bg-muted p-2");
});

test("each text scale maps to one size class and keeps the colour", () => {
  expect(messageTextClass("compact")).toBe("text-[11px] text-foreground");
  expect(messageTextClass("default")).toBe("text-xs text-foreground");
  expect(messageTextClass("large")).toBe("text-sm text-foreground");
  // A caller can override the colour, e.g. for a muted status line.
  expect(messageTextClass("large", "text-muted-foreground")).toBe("text-sm text-muted-foreground");
});

test("each bubble tone tints the row and keeps the spacing", () => {
  expect(messageRowClass("muted")).toContain("bg-muted");
  expect(messageRowClass("sky")).toContain("bg-sky-500/10");
  expect(messageRowClass("violet")).toContain("bg-violet-500/10");
  expect(messageRowClass("amber")).toContain("bg-amber-500/10");
  expect(messageRowClass("rose")).toContain("bg-rose-500/10");
  expect(messageRowClass("rose")).toContain("rounded-(--radius)");
  expect(messageRowClass("rose")).toContain("p-2");
});

test("stored values are repaired instead of trusted", () => {
  expect(normalizeAppearance(null)).toEqual(defaultPhoneAppearance());
  expect(normalizeAppearance("large")).toEqual(defaultPhoneAppearance());
  expect(normalizeAppearance(["large"])).toEqual(defaultPhoneAppearance());
  expect(normalizeAppearance({ textScale: "huge", bubble: "plaid" })).toEqual(defaultPhoneAppearance());
  expect(normalizeAppearance({ textScale: "compact" })).toEqual({ textScale: "compact", bubble: "muted" });
  expect(normalizeAppearance({ bubble: "sky" })).toEqual({ textScale: "default", bubble: "sky" });
});

test("the guards accept exactly the offered options", () => {
  for (const option of TEXT_SCALE_OPTIONS) expect(isPhoneTextScale(option.value)).toBe(true);
  for (const option of BUBBLE_TONE_OPTIONS) expect(isPhoneBubbleTone(option.value)).toBe(true);
  expect(isPhoneTextScale("Compact")).toBe(false);
  expect(isPhoneBubbleTone("")).toBe(false);
});

test("the summary names both choices", () => {
  expect(appearanceSummary({ textScale: "default", bubble: "muted" })).toBe("Default text, neutral rows");
  expect(appearanceSummary({ textScale: "large", bubble: "violet" })).toBe("Large text, violet rows");
});
