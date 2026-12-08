import { expect, test } from "nsh/test";

import {
  compactTokenCount,
  contextUsageBarWidth,
  contextUsageDetail,
  contextUsageFromNotification,
  contextUsageFromReply,
  contextUsageLabel,
  contextUsagePercent,
  contextUsageTone,
  mergeContextUsage,
} from "../src/ui/phone-context";

test("a token usage notification nests its numbers under usage", () => {
  const update = contextUsageFromNotification({
    threadId: "thread-1",
    usage: { tokensUsed: 41_800, contextWindow: 200_000 },
  });
  expect(update).toEqual({
    threadId: "thread-1",
    usage: { used: 41_800, limit: 200_000, percent: 21 },
  });
});

test("the runtime may spell the numbers in snake_case under an event", () => {
  const update = contextUsageFromNotification({
    event: { thread_id: "thread-2", total_tokens: 90_000, max_tokens: 120_000 },
  });
  expect(update?.threadId).toBe("thread-2");
  expect(update?.usage.used).toBe(90_000);
  expect(update?.usage.limit).toBe(120_000);
  expect(update?.usage.percent).toBe(75);
});

test("a notification without a thread id is ignored", () => {
  expect(contextUsageFromNotification({ usage: { tokensUsed: 10 } })).toBe(null);
});

test("the read reply is accepted flat or wrapped", () => {
  expect(contextUsageFromReply({ tokensUsed: 1000, tokenLimit: 4000 })).toEqual({
    used: 1000,
    limit: 4000,
    percent: 25,
  });
  expect(contextUsageFromReply({ result: { inputTokens: 3000, maxInputTokens: 10_000 } })).toEqual({
    used: 3000,
    limit: 10_000,
    percent: 30,
  });
  expect(contextUsageFromReply({ nothing: true })).toBe(null);
});

test("a later frame that carries one number keeps the other one", () => {
  const merged = mergeContextUsage(
    { used: 1000, limit: 8000, percent: 13 },
    { used: 6000, limit: null, percent: null },
  );
  expect(merged).toEqual({ used: 6000, limit: 8000, percent: 75 });
  // Nothing new means nothing changes.
  expect(mergeContextUsage(merged, null)).toBe(merged);
});

test("labels and details read the way a composer corner should", () => {
  expect(compactTokenCount(950)).toBe("950");
  expect(compactTokenCount(18_400)).toBe("18.4k");
  expect(compactTokenCount(272_000)).toBe("272k");
  expect(compactTokenCount(1_250_000)).toBe("1.3M");
  const usage = { used: 41_800, limit: 200_000, percent: 21 };
  expect(contextUsageLabel(usage)).toBe("21% of 200k");
  expect(contextUsageDetail(usage)).toBe("41.8k of 200k tokens");
  expect(contextUsageLabel({ used: 900, limit: null, percent: null })).toBe("900 tokens");
  expect(contextUsageDetail(null)).toBe("The runtime has not reported context usage for this task.");
});

test("the bar warns before the window is full, and never overflows", () => {
  expect(contextUsagePercent({ used: 50, limit: 200, percent: null })).toBe(25);
  expect(contextUsagePercent({ used: null, limit: null, percent: 120 })).toBe(100);
  expect(contextUsageTone({ used: 10, limit: 100, percent: 10 })).toBe("ok");
  expect(contextUsageTone({ used: 80, limit: 100, percent: 80 })).toBe("warn");
  expect(contextUsageTone({ used: 95, limit: 100, percent: 95 })).toBe("blocked");
  expect(contextUsageTone(null)).toBe("neutral");
  expect(contextUsageBarWidth({ used: 41_800, limit: 200_000, percent: 21 })).toBe("21%");
  expect(contextUsageBarWidth(null)).toBe("0%");
});
