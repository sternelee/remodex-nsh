import { expect, test } from "nsh/test";
import {
  alertToClose,
  badgeAfterFinish,
  completionAlert,
  failureMessageOf,
} from "../src/ui/phone-alerts";

test("a settled turn alerts with the task title", () => {
  expect(completionAlert({
    method: "turn/completed",
    threadId: "th_1",
    openThreadId: "th_2",
    title: "Fix the flaky test",
  })).toEqual({ id: "turn-th_1", title: "Fix the flaky test", body: "Response ready" });
});

test("the task on screen never alerts", () => {
  expect(completionAlert({
    method: "turn/completed",
    threadId: "th_1",
    openThreadId: "th_1",
    title: "Fix the flaky test",
  })).toBe(null);
});

test("a failure carries the Mac's own message, or a fallback", () => {
  expect(completionAlert({
    method: "turn/failed",
    threadId: "th_1",
    openThreadId: null,
    title: "Fix the flaky test",
    failureMessage: "  Codex exited with 2  ",
  })?.body).toBe("Codex exited with 2");
  expect(completionAlert({
    method: "turn/failed",
    threadId: "th_1",
    openThreadId: null,
  })?.body).toBe("Run failed");
});

test("anything that is not a settle, or has no task, stays silent", () => {
  expect(completionAlert({ method: "turn/started", threadId: "th_1", openThreadId: null })).toBe(null);
  expect(completionAlert({ method: "turn/completed", threadId: "   ", openThreadId: null })).toBe(null);
});

test("an unknown task still gets a usable title", () => {
  expect(completionAlert({ method: "turn/completed", threadId: "th_9", openThreadId: null })?.title).toBe(
    "Codex task"
  );
});

test("the badge counts finishes and never goes negative", () => {
  expect(badgeAfterFinish(0)).toBe(0);
  expect(badgeAfterFinish(-2)).toBe(0);
  expect(badgeAfterFinish(Number.NaN)).toBe(0);
  expect(badgeAfterFinish(3)).toBe(3);
  expect(badgeAfterFinish(400)).toBe(99);
  expect(badgeAfterFinish(2.7)).toBe(2);
});

test("closing an alert needs a task id", () => {
  expect(alertToClose("th_1")).toBe("turn-th_1");
  expect(alertToClose(null)).toBe("");
  expect(alertToClose("  ")).toBe("");
});

test("the failure message is read from any of the shapes the Mac sends", () => {
  expect(failureMessageOf({ message: "boom" })).toBe("boom");
  expect(failureMessageOf({ error: { message: "nested boom" } })).toBe("nested boom");
  expect(failureMessageOf({ reason: "  " })).toBe(null);
  expect(failureMessageOf({})).toBe(null);
});
