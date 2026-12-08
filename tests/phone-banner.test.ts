import { expect, test } from "nsh/test";
import { bannerClasses, bannerLine, finishBanner } from "../src/ui/phone-banner";

test("a finished turn banners with the task's name", () => {
  const banner = finishBanner({
    method: "turn/completed",
    threadId: "thread_a",
    title: "Ship the phone client",
    failureMessage: null,
    openThreadId: "thread_b",
  });
  expect(banner?.title).toBe("Turn finished");
  expect(banner?.subtitle).toBe("Ship the phone client");
  expect(banner?.tone).toBe("success");
  expect(banner?.detailLines).toEqual([]);
  expect(banner?.actionLabel).toBe("Open task");
  expect(bannerLine(banner!)).toBe("Turn finished · Ship the phone client");
});

test("a failure keeps the reason and offers the way back", () => {
  const banner = finishBanner({
    method: "turn/failed",
    threadId: "thread_a",
    title: null,
    failureMessage: "The model was rate limited.",
    openThreadId: "thread_b",
  });
  expect(banner?.title).toBe("Turn failed");
  expect(banner?.subtitle).toBe("Untitled task");
  expect(banner?.detailLines).toEqual(["The model was rate limited."]);
  expect(banner?.tone).toBe("danger");
  expect(bannerLine(banner!)).toContain("rate limited");
});

test("a failure without a message still says something specific", () => {
  const banner = finishBanner({
    method: "turn/failed",
    threadId: "thread_a",
    title: "Long run",
    failureMessage: "   ",
    openThreadId: null,
  });
  expect(banner?.detailLines[0]).toBe("The run stopped before it finished.");
});

test("the open task needs no action, and other methods raise nothing", () => {
  const open = finishBanner({
    method: "turn/completed",
    threadId: "thread_a",
    title: "Long run",
    failureMessage: null,
    openThreadId: "thread_a",
  });
  expect(open?.actionLabel).toBe(null);
  expect(
    finishBanner({ method: "turn/started", threadId: "thread_a", title: null, failureMessage: null, openThreadId: null })
  ).toBe(null);
  expect(
    finishBanner({ method: "turn/completed", threadId: "", title: null, failureMessage: null, openThreadId: null })
  ).toBe(null);
});

test("each tone has its own tint", () => {
  expect(bannerClasses("success").container).toContain("border-emerald-500/40");
  expect(bannerClasses("warning").container).toContain("border-amber-500/40");
  expect(bannerClasses("danger").container).toContain("border-destructive/40");
  expect(bannerClasses("danger").title).toContain("text-destructive");
  expect(bannerClasses("success").title).toContain("text-foreground");
});
