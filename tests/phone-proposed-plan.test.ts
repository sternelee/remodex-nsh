import { expect, test } from "nsh/test";
import {
  containsProposedPlan,
  parseProposedPlan,
  planApprovalPrompt,
  planSummary,
  stripProposedPlan,
} from "../src/ui/phone-proposed-plan";

const BODY = `### Plan
1. Read the bridge's session module
2. Rewrite the reconnect path
- Keep the existing tests green`;

test("a plan envelope is pulled out of the message body", () => {
  const plan = parseProposedPlan(`Here is what I would do:\n<proposed_plan>\n${BODY}\n</proposed_plan>\n`);
  expect(plan?.body).toBe(BODY);
  expect(plan?.summary).toBe("Plan");
});

test("the envelope is removed from what the user reads", () => {
  const text = `Intro.\n\n<proposed_plan>\n${BODY}\n</proposed_plan>\n\nOutro.`;
  expect(stripProposedPlan(text)).toBe("Intro.\n\nOutro.");
  expect(stripProposedPlan(`<proposed_plan>\n${BODY}\n</proposed_plan>`)).toBe("");
});

test("the tag is matched whatever its case, and only when closed", () => {
  expect(containsProposedPlan("<PROPOSED_PLAN>do it</PROPOSED_PLAN>")).toBe(true);
  expect(containsProposedPlan("<proposed_plan>do it")).toBe(false);
  expect(parseProposedPlan("<proposed_plan>   </proposed_plan>")).toBe(null);
  expect(parseProposedPlan(null)).toBe(null);
  expect(containsProposedPlan(undefined)).toBe(false);
});

test("a summary skips decoration and long lines are cut", () => {
  expect(planSummary("   \n#  \n## Ship it\nmore")).toBe("Ship it");
  expect(planSummary("- * a deliberate start")).toBe("a deliberate start");
  const long = planSummary(`1. ${"x".repeat(200)}`)!;
  expect(long.length).toBe(118);
  expect(long.endsWith("…")).toBe(true);
});

test("approving a plan sends the plan itself, not a pointer to it", () => {
  const plan = parseProposedPlan(`<proposed_plan>\n${BODY}\n</proposed_plan>`)!;
  expect(planApprovalPrompt(plan)).toBe(`Implement this plan:\n${BODY}`);
});

test("two envelopes in one body both leave, and blank runs collapse", () => {
  const text = `a\n\n\n<proposed_plan>x</proposed_plan>\n\n\n<proposed_plan>y</proposed_plan>\n\n\nb`;
  expect(stripProposedPlan(text)).toBe("a\n\nb");
});
