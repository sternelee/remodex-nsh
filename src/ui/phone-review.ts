// FILE: phone-review.ts
// Purpose: Builds the `review/start` request the app-server expects, and the words the row shows.
// Layer: UI model
// Exports: CodexReviewTarget, ReviewStartParams, reviewStartParams, reviewPromptText,
//          reviewTargetLabel, reviewTargetFromBranch
// Depends on: nothing

/** What to review: the working tree as it stands, or everything since a base branch. */
export type CodexReviewTarget =
  | { type: "uncommittedChanges" }
  | { type: "baseBranch"; branch: string };

export interface ReviewStartParams {
  threadId: string;
  delivery: "inline";
  target: CodexReviewTarget;
}

/**
 * The original refuses a base-branch review without a branch instead of sending
 * `branch: ""`, which the runtime would answer by reviewing nothing.
 */
export function reviewStartParams(
  threadId: string,
  target: CodexReviewTarget,
): ReviewStartParams {
  const id = threadId.trim();
  if (!id) throw new Error("Choose a task before starting a review.");
  if (target.type === "baseBranch") {
    const branch = target.branch.trim();
    if (!branch) throw new Error("Choose a base branch before starting this review.");
    return { threadId: id, delivery: "inline", target: { type: "baseBranch", branch } };
  }
  return { threadId: id, delivery: "inline", target: { type: "uncommittedChanges" } };
}

/** The reviewer's row is the prompt the original writes into the task. */
export function reviewPromptText(target: CodexReviewTarget): string {
  if (target.type === "baseBranch") {
    const branch = target.branch.trim();
    return branch ? `Review against base branch ${branch}` : "Review against base branch";
  }
  return "Review current changes";
}

/** Short label for the button that starts the review. */
export function reviewTargetLabel(target: CodexReviewTarget): string {
  if (target.type === "baseBranch") {
    const branch = target.branch.trim();
    return branch ? `Review against ${branch}` : "Review against a branch";
  }
  return "Review current changes";
}

/** A branch name typed by hand, or null when the field is empty. */
export function reviewTargetFromBranch(branch: string | null | undefined): CodexReviewTarget | null {
  const trimmed = (branch ?? "").trim();
  return trimmed ? { type: "baseBranch", branch: trimmed } : null;
}
