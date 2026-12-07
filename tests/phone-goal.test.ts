import { expect, test } from "nsh/test";
import {
  GOAL_EPHEMERAL_MESSAGE,
  GOAL_UNSUPPORTED_MESSAGE,
  formatElapsedSeconds,
  formatTokenCount,
  goalCanContinue,
  goalChip,
  goalErrorMessage,
  goalFrom,
  goalFromReply,
  goalIsResumable,
  goalIsTerminal,
  goalSetParams,
  goalUsageSummary,
  parseGoalBudget,
} from "../src/ui/phone-goal";

const GOAL = {
  threadId: "thread_a",
  objective: "Rewrite the relay",
  status: "active",
  tokenBudget: 20000,
  tokensUsed: 4000,
  timeUsedSeconds: 90,
  createdAt: 10,
  updatedAt: 20,
};

test("goals decode the wire payload and refuse partial ones", () => {
  const goal = goalFrom(GOAL)!;
  expect(goal.threadId).toBe("thread_a");
  expect(goal.status).toBe("active");
  expect(goal.tokenBudget).toBe(20000);
  expect(goalUsageSummary(goal)).toBe("4K / 20K tokens");
  expect(goalChip(goal)).toBe("Active · 4K / 20K tokens");

  // An unknown status or a missing objective is not a goal.
  expect(goalFrom({ ...GOAL, status: "sleepy" })).toBe(null);
  expect(goalFrom({ ...GOAL, objective: undefined } as never)).toBe(null);
  // Snapshots nest the goal under `goal`.
  expect(goalFromReply({ goal: GOAL })?.objective).toBe("Rewrite the relay");
  // Unbudgeted goals report elapsed time instead of tokens.
  const timed = goalFrom({ ...GOAL, tokenBudget: null, timeUsedSeconds: 3_900 })!;
  expect(goalUsageSummary(timed)).toBe("1h 5m");
});

test("goal statuses drive the chip actions", () => {
  const paused = goalFrom({ ...GOAL, status: "paused", tokensUsed: 0 })!;
  expect(goalIsResumable(paused)).toBe(true);
  expect(goalCanContinue(paused)).toBe(false);
  expect(goalIsTerminal(goalFrom({ ...GOAL, status: "complete" })!)).toBe(true);
  expect(goalIsResumable(goalFrom({ ...GOAL, status: "active" })!)).toBe(false);
});

test("goal updates keep omitted fields and clear a budget explicitly", () => {
  expect(goalSetParams("thread_a", { status: "paused" })).toEqual({
    threadId: "thread_a",
    status: "paused",
  });
  expect(goalSetParams("thread_a", { tokenBudget: null })).toEqual({
    threadId: "thread_a",
    tokenBudget: null,
  });
  expect(goalSetParams("thread_a", { objective: "Ship it", tokenBudget: 12 })).toEqual({
    threadId: "thread_a",
    objective: "Ship it",
    tokenBudget: 12,
  });
  expect(parseGoalBudget("  ")).toEqual({ budget: null });
  expect(parseGoalBudget("0")).toEqual({ error: "Token budget must be a positive whole number." });
  expect(parseGoalBudget("2.5")).toEqual({ error: "Token budget must be a positive whole number." });
  expect(parseGoalBudget("1500")).toEqual({ budget: 1500 });
});

test("goal failures read as instructions, not RPC codes", () => {
  expect(goalErrorMessage("Ephemeral thread does not support goals")).toBe(GOAL_EPHEMERAL_MESSAGE);
  expect(goalErrorMessage("method not found", -32601)).toBe(GOAL_UNSUPPORTED_MESSAGE);
  expect(goalErrorMessage("goals feature is disabled")).toBe(GOAL_UNSUPPORTED_MESSAGE);
  expect(goalErrorMessage("thread not found")).toBe("thread not found");
  expect(formatTokenCount(999)).toBe("999");
  expect(formatTokenCount(1_500)).toBe("1.5K");
  expect(formatTokenCount(2_000_000)).toBe("2.0M");
  expect(formatElapsedSeconds(59)).toBe("59s");
  expect(formatElapsedSeconds(3_600)).toBe("1h");
});
