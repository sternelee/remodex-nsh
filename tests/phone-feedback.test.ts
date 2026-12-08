import { expect, test } from "nsh/test";

import {
  FEEDBACK_SUBJECT,
  SUPPORT_EMAIL,
  feedbackBody,
  feedbackMailtoUrl,
  redactedThreadId,
  sanitizeFeedbackError,
} from "../src/ui/phone-feedback";

const NOW = Date.parse("2026-05-01T10:00:00.000Z");

test("a report keeps a stub of the thread id, never the whole handle", () => {
  expect(redactedThreadId("thread_0123456789abcdef")).toBe("thread_0...cdef");
  expect(redactedThreadId("short")).toBe(null);
  expect(redactedThreadId(null)).toBe(null);
});

test("the error is one line per source line, without the home folder", () => {
  expect(sanitizeFeedbackError("a\r\n  b  \n\n\nc", "/Users/ana")).toBe("a\nb\nc");
  expect(sanitizeFeedbackError("open /Users/ana/Developer/app failed", "/Users/ana")).toBe(
    "open ~/Developer/app failed",
  );
  expect(sanitizeFeedbackError("x".repeat(900)).length).toBe(600);
});

test("a report without an error has no body", () => {
  expect(feedbackBody({ errorMessage: "   ", appLabel: "Remodex 4.0.0", now: NOW })).toBe(null);
  const url = feedbackMailtoUrl({ errorMessage: null, appLabel: "Remodex 4.0.0", now: NOW });
  expect(url).toBe(`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(FEEDBACK_SUBJECT)}`);
});

test("the body carries the context the developer needs", () => {
  const body = feedbackBody({
    errorMessage: "Handshake failed at /Users/ana/app",
    threadId: "thread_0123456789abcdef",
    connected: false,
    appLabel: "Remodex 4.0.0 (iPhone)",
    cliVersion: " 1.2.3 ",
    homeDir: "/Users/ana",
    now: NOW,
  });
  expect(body).toContain("I hit this Remodex error:");
  expect(body).toContain("Handshake failed at ~/app");
  expect(body).toContain("- Time: 2026-05-01T10:00:00.000Z");
  expect(body).toContain("- Thread: thread_0...cdef");
  expect(body).toContain("- Connected: no");
  expect(body).toContain("- App: Remodex 4.0.0 (iPhone)");
  expect(body).toContain("- Remodex CLI: 1.2.3");
  expect(body).toContain("Write what caused this issue");
});

test("the mailto is addressed to the developer with an encoded body", () => {
  const url = feedbackMailtoUrl({
    errorMessage: "boom",
    appLabel: "Remodex 4.0.0",
    now: NOW,
    connected: true,
  });
  expect(url.startsWith(`mailto:${SUPPORT_EMAIL}?subject=`)).toBe(true);
  expect(url).toContain("Share%20Feedback%20on%20Remodex");
  expect(url).toContain("body=I%20hit%20this%20Remodex%20error%3A");
  expect(url).toContain("-%20Connected%3A%20yes");
});
