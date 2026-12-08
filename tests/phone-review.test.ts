import { expect, test } from "nsh/test";

import {
  reviewPromptText,
  reviewStartParams,
  reviewTargetFromBranch,
  reviewTargetLabel,
} from "../src/ui/phone-review";

test("a working-tree review asks for the uncommitted changes", () => {
  expect(reviewStartParams("thread_1", { type: "uncommittedChanges" })).toEqual({
    threadId: "thread_1",
    delivery: "inline",
    target: { type: "uncommittedChanges" },
  });
  expect(reviewPromptText({ type: "uncommittedChanges" })).toBe("Review current changes");
});

test("a base-branch review trims the branch and refuses an empty one", () => {
  expect(reviewStartParams("thread_1", { type: "baseBranch", branch: "  main  " })).toEqual({
    threadId: "thread_1",
    delivery: "inline",
    target: { type: "baseBranch", branch: "main" },
  });
  let message = "";
  try {
    reviewStartParams("thread_1", { type: "baseBranch", branch: "   " });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toBe("Choose a base branch before starting this review.");
});

test("a review without a task is refused before it reaches the runtime", () => {
  let message = "";
  try {
    reviewStartParams("  ", { type: "uncommittedChanges" });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toBe("Choose a task before starting a review.");
});

test("the labels name what is being reviewed", () => {
  expect(reviewPromptText({ type: "baseBranch", branch: "release/2.0" })).toBe(
    "Review against base branch release/2.0",
  );
  expect(reviewTargetLabel({ type: "uncommittedChanges" })).toBe("Review current changes");
  expect(reviewTargetLabel({ type: "baseBranch", branch: "main" })).toBe("Review against main");
  expect(reviewTargetLabel({ type: "baseBranch", branch: "" })).toBe("Review against a branch");
});

test("a typed branch becomes a target, and an empty field stays empty", () => {
  expect(reviewTargetFromBranch("  dev ")).toEqual({ type: "baseBranch", branch: "dev" });
  expect(reviewTargetFromBranch("")).toBe(null);
  expect(reviewTargetFromBranch(null)).toBe(null);
});
