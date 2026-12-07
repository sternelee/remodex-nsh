// Rate-limit buckets: runtimes disagree about the payload shape, so the phone
// reads keyed, nested, enveloped and flattened replies, labels windows by
// duration, and merges realtime updates like the original status sheet.

import { expect, test } from "nsh/test";
import {
  decodeRateLimitBuckets,
  durationLabel,
  mergeRateLimitBuckets,
  rateLimitBucketsFromMessage,
  rateLimitRowSummary,
  visibleRateLimitRows,
} from "../src/ui/phone-usage";

const NOW = 1_700_000_000_000;

test("keyed, nested, enveloped and flattened rate-limit payloads all decode", () => {
  const keyed = decodeRateLimitBuckets({
    rateLimitsByLimitId: {
      codex: {
        limitName: "Codex",
        primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: NOW / 1000 },
        secondary: { used_percent: 18, window_duration_mins: 10080 },
      },
    },
  });
  expect(keyed.length).toBe(1);
  expect(keyed[0]?.limitId).toBe("codex");
  expect(keyed[0]?.primary?.usedPercent).toBe(42);
  expect(keyed[0]?.primary?.resetsAt).toBe(NOW);
  expect(keyed[0]?.secondary?.durationMins).toBe(10080);

  const nested = decodeRateLimitBuckets({
    rate_limits: { primary: { usedPercent: 10, windowDurationMins: 60 } },
  });
  // A nested payload with direct windows becomes one row per window.
  expect(nested.map((bucket) => bucket.limitId)).toEqual(["primary"]);

  // A single bucket under `rateLimits` (no direct windows) stays one bucket.
  const single = decodeRateLimitBuckets({
    rateLimits: { primary: { usedPercent: 5, windowDurationMins: 60 } },
  });
  expect(single.length).toBe(1);
  expect(single[0]?.limitId).toBe("primary");

  const enveloped = rateLimitBucketsFromMessage({
    jsonrpc: "2.0",
    id: 1,
    result: { rateLimitsByLimitId: { codex: { primary: { usedPercent: 7 } } } },
  });
  expect(enveloped[0]?.primary?.usedPercent).toBe(7);

  const flattened = decodeRateLimitBuckets({
    primary: { usedPercent: 3, windowDurationMins: 300 },
    secondary: { usedPercent: 4, windowDurationMins: 10080 },
    limitName: "Codex",
  });
  expect(flattened.map((bucket) => bucket.limitId)).toEqual(["primary", "secondary"]);
  expect(flattened[1]?.limitName).toBe(null);
  expect(decodeRateLimitBuckets({})).toEqual([]);
  expect(decodeRateLimitBuckets(null)).toEqual([]);
});

test("windows are labelled by duration and shown once per label", () => {
  expect(durationLabel(300)).toBe("5h");
  expect(durationLabel(10080)).toBe("Weekly");
  expect(durationLabel(1440)).toBe("1d");
  expect(durationLabel(20160)).toBe("2w");
  expect(durationLabel(90)).toBe("90m");
  expect(durationLabel(null)).toBe(null);
  expect(durationLabel(0)).toBe(null);

  // Two buckets claim the same "5h" label; the fuller one wins.
  const rows = visibleRateLimitRows([
    { limitId: "a", limitName: "Codex", primary: { usedPercent: 30, durationMins: 300, resetsAt: null }, secondary: null },
    { limitId: "b", limitName: "Other", primary: { usedPercent: 80, durationMins: 300, resetsAt: null }, secondary: null },
    { limitId: "c", limitName: "Weekly", primary: { usedPercent: 10, durationMins: 10080, resetsAt: null }, secondary: null },
  ]);
  expect(rows.map((row) => row.label)).toEqual(["5h", "Weekly"]);
  expect(rows[0]?.window.usedPercent).toBe(80);

  // Equal fullness: the sooner reset wins.
  const tie = visibleRateLimitRows([
    { limitId: "a", limitName: null, primary: { usedPercent: 50, durationMins: 60, resetsAt: NOW + 60_000 }, secondary: null },
    { limitId: "b", limitName: null, primary: { usedPercent: 50, durationMins: 60, resetsAt: NOW + 30_000 }, secondary: null },
  ]);
  expect(tie[0]?.window.resetsAt).toBe(NOW + 30_000);

  expect(rateLimitRowSummary({ id: "x", label: "5h", window: { usedPercent: 42, durationMins: 300, resetsAt: NOW + 4 * 3600_000 } }, NOW)).toBe(
    "42% used · resets in 4h"
  );
  expect(rateLimitRowSummary({ id: "x", label: "5h", window: { usedPercent: 120, durationMins: null, resetsAt: NOW - 1000 } }, NOW)).toBe(
    "100% used · resets soon"
  );
});

test("realtime updates merge into the buckets they name", () => {
  const existing = [
    {
      limitId: "codex",
      limitName: "Codex",
      primary: { usedPercent: 10, durationMins: 300, resetsAt: null },
      secondary: { usedPercent: 20, durationMins: 10080, resetsAt: null },
    },
  ];
  // A partial update names only the primary window.
  const merged = mergeRateLimitBuckets(existing, [
    { limitId: "codex", limitName: null, primary: { usedPercent: 55, durationMins: 300, resetsAt: null }, secondary: null },
  ]);
  expect(merged.length).toBe(1);
  expect(merged[0]?.primary?.usedPercent).toBe(55);
  // The name and the untouched window survive the merge.
  expect(merged[0]?.limitName).toBe("Codex");
  expect(merged[0]?.secondary?.usedPercent).toBe(20);
  // An empty update changes nothing; an empty base adopts the update.
  expect(mergeRateLimitBuckets(existing, [])[0]?.primary?.usedPercent).toBe(10);
  expect(mergeRateLimitBuckets([], existing).length).toBe(1);
});
