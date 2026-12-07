import { test, expect } from "nsh/test";
import {
  GUARDIAN_RETRY_DESKTOP_REASON,
  GUARDIAN_RETRY_EXPIRED_REASON,
  GUARDIAN_RETRY_LIVE_SESSION_REASON,
  GUARDIAN_RETRY_UNSAFE_REASON,
  GuardianRetryTokens,
  coreDeniedEvent,
  guardianActionSummary,
  guardianReviewFrom,
  guardianStatus,
  guardianStatusTitle,
  guardianRetryParams,
} from "../src/ui/phone-guardian";

const commandAction = { type: "command", source: "shell", command: "rm -rf build", cwd: "/repo" };

function reviewParams(overrides: Record<string, unknown> = {}) {
  const { status, ...rest } = overrides as Record<string, unknown>;
  return {
    threadId: "thread_1",
    reviewId: "review_1",
    turnId: "turn_1",
    review: {
      status: status ?? "denied",
      riskLevel: "high",
      rationale: "would delete build output",
    },
    action: commandAction,
    startedAtMs: 1_700_000_000_000,
    completedAtMs: 1_700_000_001_000,
    decisionSource: "autoReview",
    ...rest,
  } as never;
}

test("auto approval reviews decode the fields the retry path needs", () => {
  const approved = guardianReviewFrom(reviewParams({ status: "approved" }));
  expect(approved?.status).toBe("approved");
  expect(approved?.actionSummary).toBe("rm -rf build");
  expect(approved?.retryUnavailableReason).toBe(null);
  expect(guardianStatusTitle(approved!.status)).toBe("Approved automatically");

  const denied = guardianReviewFrom(reviewParams());
  expect(denied?.status).toBe("denied");
  expect(denied?.rationale).toBe("would delete build output");
  expect(denied?.retryUnavailableReason).toBe(null);
  expect(denied?.action).toBe(commandAction);

  expect(guardianStatus("timedOut")).toBe("timedOut");
  expect(guardianStatus("weird")).toBe("unknown");
  // An unrecognised status with a value is kept (the runtime may add one), but a
  // review with no status at all is not a review.
  expect(guardianReviewFrom(reviewParams({ status: "weird" }))?.status).toBe("unknown");
  expect(guardianReviewFrom(reviewParams({ review: {} }))).toBe(null);
  expect(guardianReviewFrom(reviewParams({ reviewId: "" }))).toBe(null);
  expect(guardianReviewFrom(reviewParams({ action: undefined }))).toBe(null);

  const flat = guardianReviewFrom({ threadId: "t", reviewId: "r", turnId: "u", status: "approved", action: commandAction } as never);
  expect(flat?.status).toBe("approved");
  expect(flat?.retryUnavailableReason).toBe(null);
});

test("a review that cannot be replayed says why instead of offering a dead retry", () => {
  const desktop = guardianReviewFrom(reviewParams({ remodexDesktopIpcMirror: true }));
  expect(desktop?.retryUnavailableReason).toBe(GUARDIAN_RETRY_DESKTOP_REASON);

  const unsupported = guardianReviewFrom(reviewParams({ remodexGuardianRetrySupported: false }));
  expect(unsupported?.retryUnavailableReason).toBe(GUARDIAN_RETRY_DESKTOP_REASON);

  const unsafe = guardianReviewFrom(reviewParams({ action: { type: "command", command: "ls" } }));
  expect(unsafe?.status).toBe("denied");
  expect(unsafe?.retryUnavailableReason).toBe(GUARDIAN_RETRY_UNSAFE_REASON);
});

test("denied events are rebuilt in the runtime's own spelling", () => {
  const review = guardianReviewFrom(reviewParams())!;
  const event = coreDeniedEvent({
    reviewId: review.reviewId,
    turnId: review.turnId,
    action: review.action,
    startedAtMs: review.startedAtMs,
    completedAtMs: review.completedAtMs,
    targetItemId: review.targetItemId,
    riskLevel: review.riskLevel,
    userAuthorization: review.userAuthorization,
    rationale: review.rationale,
    decisionSource: review.decisionSource,
  });
  expect(event?.status).toBe("denied");
  expect(event?.turn_id).toBe("turn_1");
  expect(event?.started_at_ms).toBe(1_700_000_000_000);
  expect(event?.decision_source).toBe("auto_review");
  expect(event?.risk_level).toBe("high");
  expect(event?.action).toEqual({ type: "command", source: "shell", command: "rm -rf build", cwd: "/repo" });

  const patch = coreDeniedEvent({
    reviewId: "review_2",
    turnId: "turn_2",
    action: { type: "applyPatch", cwd: "/repo", files: ["src/a.ts"] },
    startedAtMs: 1,
    completedAtMs: null,
    targetItemId: null,
    riskLevel: null,
    userAuthorization: null,
    rationale: null,
    decisionSource: null,
  });
  expect(patch?.action).toEqual({ type: "apply_patch", cwd: "/repo", files: ["src/a.ts"] });
  expect(patch?.completed_at_ms).toBe(undefined);

  expect(
    coreDeniedEvent({
      reviewId: "review_3",
      turnId: "turn_3",
      action: { type: "command", source: "shell", command: "ls" },
      startedAtMs: 1,
      completedAtMs: null,
      targetItemId: null,
      riskLevel: null,
      userAuthorization: null,
      rationale: null,
      decisionSource: null,
    }),
  ).toBe(null);
});

test("action summaries read like the sentence the phone shows", () => {
  expect(guardianActionSummary({ type: "execve", program: "/bin/ls", argv: ["ls", "-la", "my file"] })).toBe("ls -la 'my file'");
  expect(guardianActionSummary({ type: "execve", program: "/bin/ls", argv: [] })).toBe("/bin/ls");
  expect(guardianActionSummary({ type: "applyPatch", files: ["a.ts"] })).toBe("Edit a.ts");
  expect(guardianActionSummary({ type: "applyPatch", files: ["a.ts", "b.ts"] })).toBe("Edit 2 files: a.ts, b.ts");
  expect(guardianActionSummary({ type: "networkAccess", host: "api.openai.com", port: 443 })).toBe("Access api.openai.com:443");
  expect(guardianActionSummary({ type: "networkAccess" })).toBe("Access the network");
  expect(guardianActionSummary({ type: "mcpToolCall", server: "github", toolTitle: "Search" })).toBe("github.Search");
  expect(guardianActionSummary({ type: "requestPermissions", permissions: { network: true, fileSystem: {} } })).toBe(
    "Request network and file access",
  );
  expect(guardianActionSummary({ type: "requestPermissions", reason: "read the log" })).toBe("read the log");
  expect(guardianActionSummary({ type: "somethingElse" })).toBe("Requested action");
  expect(guardianActionSummary(undefined)).toBe("Requested action");
});

test("retry tokens are one shot, expiring, and bounded", () => {
  let now = 1_000;
  const tokens = new GuardianRetryTokens(2, 5_000, () => now);
  const review = guardianReviewFrom(reviewParams())!;

  const stored = tokens.store(review);
  expect(stored.retryEvent).not.toBe(null);
  expect(tokens.size()).toBe(1);

  const token = tokens.take("thread_1", "review_1");
  expect(token?.event.turn_id).toBe("turn_1");
  expect(tokens.take("thread_1", "review_1")).toBe(null);

  const missing = tokens.withMissingReason(review);
  expect(missing.retryUnavailableReason).toBe(GUARDIAN_RETRY_LIVE_SESSION_REASON);

  tokens.store(review);
  now += 5_001;
  expect(tokens.take("thread_1", "review_1")).not.toBe(null);
  expect(tokens.size()).toBe(0);

  tokens.store(review);
  tokens.store(guardianReviewFrom(reviewParams({ reviewId: "review_2" }))!);
  tokens.store(guardianReviewFrom(reviewParams({ reviewId: "review_3" }))!);
  expect(tokens.size()).toBe(2);
  expect(tokens.take("thread_1", "review_1")).toBe(null);
  expect(tokens.take("thread_1", "review_3")).not.toBe(null);

  const replay = tokens.store(review, true);
  expect(replay.retryEvent).toBe(null);
  expect(replay.retryUnavailableReason).toBe(GUARDIAN_RETRY_LIVE_SESSION_REASON);

  const approved = tokens.store(guardianReviewFrom(reviewParams({ status: "approved" }))!);
  expect(approved.retryEvent).toBe(null);
  expect(approved.retryUnavailableReason).toBe(null);

  expect(guardianRetryParams("thread_1", { status: "denied" })).toEqual({
    threadId: "thread_1",
    event: { status: "denied" },
  });
  expect(GUARDIAN_RETRY_EXPIRED_REASON).toContain("no longer available");
});
