// Tests for relay frame budgeting, iPhone compatibility gating and bridge status.

import { test, expect } from "nsh/test";
import {
  fitRelayPayload,
  trimThreadPayloadForRelay,
  truncateRelayTextTail,
  truncateHistoryItemTextForRelay,
  compactHistoryItemForRelay,
  buildRelayHistoryCompactionTurn,
  utf8ByteLength,
  RELAY_HISTORY_IMAGE_REFERENCE_URL,
  RELAY_THREAD_PAYLOAD_SOFT_LIMIT_BYTES,
} from "../src/bridge/relay-budget";
import {
  MINIMUM_SUPPORTED_IOS_APP_VERSION,
  normalizeVersionString,
  compareNumericVersions,
  shouldEnforceIOSAppCompatibility,
  buildLegacyIOSAppCompatibilityMessage,
  buildUpdateRequiredError,
} from "../src/bridge/compat";
import {
  BRIDGE_STATUS_HEARTBEAT_INTERVAL_MS,
  RELAY_WATCHDOG_STALE_AFTER_MS,
  STALE_RELAY_STATUS_MESSAGE,
  hasRelayConnectionGoneStale,
  buildHeartbeatBridgeStatus,
  createBridgeStatusPublisher,
} from "../src/bridge/status";

function turn(index: number, text: string) {
  return {
    id: `turn-${index}`,
    status: "completed",
    items: [{ id: `item-${index}`, type: "assistant_message", role: "assistant", text }],
  };
}

test("utf8 byte length counts multi-byte characters", () => {
  expect(utf8ByteLength("abc")).toBe(3);
  expect(utf8ByteLength("é")).toBe(2);
  expect(utf8ByteLength("汉")).toBe(3);
  expect(utf8ByteLength("😀")).toBe(4);
});

test("text tails keep the newest characters", () => {
  expect(truncateRelayTextTail("short", 10)).toBe("short");
  const truncated = truncateRelayTextTail("abcdefghij", 4);
  expect(truncated).toBe("…\nghij");
});

test("history items gain a truncation marker", () => {
  const item = { id: "i1", type: "assistant_message", text: "x".repeat(40), content: [{ text: "y".repeat(40) }] };
  const truncated = truncateHistoryItemTextForRelay(item, 10) as Record<string, unknown>;
  expect(truncated.relayTextTailTruncated).toBe(true);
  expect((truncated.text as string).startsWith("…\n")).toBe(true);
  const content = truncated.content as Array<Record<string, unknown>>;
  expect(content[0].relayTextTailTruncated).toBe(true);
  expect(truncateHistoryItemTextForRelay({ id: "small", text: "ok" }, 10)).toEqual({ id: "small", text: "ok" });
});

test("compaction markers describe what was dropped", () => {
  const marker = buildRelayHistoryCompactionTurn(12, 4, { id: "turn-0" }) as Record<string, unknown>;
  expect(marker.id).toBe("remodex-history-compacted-turn-0");
  expect(marker.status).toBe("completed");
  expect(marker.remodexSynthetic).toBe(true);
  expect(marker.remodexOmittedTurnCount).toBe(12);
  const text = ((marker.items as Array<Record<string, unknown>>)[0].text) as string;
  expect(text).toContain("Older turns omitted: 12");
  expect(text).toContain("Recent turns kept: 4");
  expect(buildRelayHistoryCompactionTurn(0, 4, { id: "t" })).toBe(null);
});

test("compacted items keep metadata and a text tail", () => {
  const compacted = compactHistoryItemForRelay({
    id: "i1",
    type: "command_execution",
    role: "assistant",
    createdAt: 123,
    ignored: { big: "x".repeat(100) },
    text: "z".repeat(50),
  }, 10);
  expect(compacted.id).toBe("i1");
  expect(compacted.createdAt).toBe(123);
  expect(compacted.relayPayloadTruncated).toBe(true);
  expect(compacted.ignored).toBe(undefined);
  expect((compacted.text as string).startsWith("…\n")).toBe(true);
});

test("small thread payloads are left untouched", () => {
  const payload = JSON.stringify({ id: 1, result: { thread: { id: "t1", turns: [turn(0, "hi")] } } });
  const result = trimThreadPayloadForRelay(JSON.parse(payload));
  expect(result.payload).toBe(null);
  expect(fitRelayPayload(payload)).toBe(payload);
});

test("oversized thread payloads keep the newest turns and flag the omission", () => {
  const big = "x".repeat(120_000);
  const turns = Array.from({ length: 40 }, (_, index) => turn(index, big));
  const parsed = { id: 7, result: { thread: { id: "t1", turns } } };
  const result = trimThreadPayloadForRelay(parsed, { softLimitBytes: 400_000, recentTurnTarget: 16 });
  expect(result.payload === null).toBe(false);
  const trimmed = JSON.parse(result.payload as string);
  expect(trimmed.id).toBe(7);
  expect(trimmed.result.thread.historyTailTruncatedForRelay).toBe(true);
  expect(trimmed.result.thread.remodexHistoryCompacted).toBe(true);
  expect(trimmed.result.thread.remodexOmittedTurnCount > 0).toBe(true);
  const kept = trimmed.result.thread.turns as Array<Record<string, unknown>>;
  expect(kept[0].remodexSynthetic).toBe(true);
  const keptReals = kept.slice(1);
  expect(keptReals[keptReals.length - 1].id).toBe("turn-39");
  expect(utf8ByteLength(result.payload as string) <= 400_000).toBe(true);
});

test("impossible budgets still shrink to a single compacted item", () => {
  const parsed = { id: 3, result: { thread: { id: "t1", turns: [turn(0, "y".repeat(50_000))] } } };
  const result = trimThreadPayloadForRelay(parsed, { softLimitBytes: 2_000, textTailLimit: 40 });
  const trimmed = JSON.parse(result.payload as string);
  const turns = trimmed.result.thread.turns as Array<Record<string, unknown>>;
  const items = turns[turns.length - 1].items as Array<Record<string, unknown>>;
  expect(items.length).toBe(1);
  expect(items[0].relayPayloadTruncated).toBe(true);
  expect((items[0].text as string).startsWith("…\n")).toBe(true);
  expect(utf8ByteLength(result.payload as string) < 20_000).toBe(true);
});

test("fitRelayPayload truncates oversized non-thread results", () => {
  const message = JSON.stringify({ id: 9, result: { output: "q".repeat(500_000) } });
  const fitted = fitRelayPayload(message, { softLimitBytes: 100_000, textTailLimit: 100 });
  const parsed = JSON.parse(fitted);
  expect(parsed.result.output.startsWith("…\n")).toBe(true);
  expect(parsed.result.relayTextTailTruncated).toBe(true);
  expect(utf8ByteLength(fitted) < 100_000).toBe(true);
});

test("malformed relay payloads pass through", () => {
  expect(fitRelayPayload("not json")).toBe("not json");
  expect(fitRelayPayload("[1,2,3]", { softLimitBytes: 1 })).toBe("[1,2,3]");
});

test("relay budget constants match the bridge", () => {
  expect(RELAY_THREAD_PAYLOAD_SOFT_LIMIT_BYTES).toBe(4 * 1024 * 1024);
  expect(RELAY_HISTORY_IMAGE_REFERENCE_URL).toBe("remodex://history-image-elided");
});

test("version strings normalize and compare numerically", () => {
  expect(MINIMUM_SUPPORTED_IOS_APP_VERSION).toBe("2.0");
  expect(normalizeVersionString(" v2.0.1 (42)")).toBe("2.0.1");
  expect(normalizeVersionString("")).toBe(null);
  expect(normalizeVersionString(undefined)).toBe(null);
  expect(compareNumericVersions("2.0.10", "2.0.9")).toBe(1);
  expect(compareNumericVersions("2.0", "2.0.0")).toBe(0);
  expect(compareNumericVersions("1.9.9", "2.0")).toBe(-1);
});

test("only outdated app versions are gated", () => {
  expect(shouldEnforceIOSAppCompatibility("2.0", "1.9.9")).toBe(true);
  expect(shouldEnforceIOSAppCompatibility("2.0", "2.0")).toBe(false);
  expect(shouldEnforceIOSAppCompatibility("2.0", "2.1")).toBe(false);
  expect(shouldEnforceIOSAppCompatibility("2.0", null)).toBe(false);
  expect(shouldEnforceIOSAppCompatibility(null, "1.0")).toBe(false);
});

test("update-required error carries the minimum version", () => {
  const error = buildUpdateRequiredError("1.4");
  expect(error.code).toBe(-32001);
  expect(error.data.errorCode).toBe("ios_app_update_required");
  expect(error.data.minimumSupportedAppVersion).toBe("2.0");
  expect(error.data.clientVersion).toBe("1.4");
  expect(buildLegacyIOSAppCompatibilityMessage(null).message).toContain("2.0 or later");
});

test("stale relay snapshots are downgraded", () => {
  expect(BRIDGE_STATUS_HEARTBEAT_INTERVAL_MS).toBe(5_000);
  expect(RELAY_WATCHDOG_STALE_AFTER_MS).toBe(45_000);
  expect(hasRelayConnectionGoneStale(1_000, { now: 46_000 })).toBe(true);
  expect(hasRelayConnectionGoneStale(1_000, { now: 45_500 })).toBe(false);
  const stale = buildHeartbeatBridgeStatus(
    { connectionStatus: "connected", pid: 42 },
    1_000,
    { now: 60_000 },
  );
  expect(stale?.connectionStatus).toBe("disconnected");
  expect(stale?.lastError).toBe(STALE_RELAY_STATUS_MESSAGE);
  const fresh = buildHeartbeatBridgeStatus({ connectionStatus: "connected" }, 59_000, { now: 60_000 });
  expect(fresh?.lastError).toBe(undefined);
  expect(buildHeartbeatBridgeStatus(null, 0)).toBe(null);
  expect(buildHeartbeatBridgeStatus({ connectionStatus: "disconnected" }, 0)?.lastError).toBe(undefined);
});

test("publisher publishes, heartbeats and stops", () => {
  const published: Array<Record<string, unknown>> = [];
  const timers: Array<() => void> = [];
  const publisher = createBridgeStatusPublisher({
    onBridgeStatus: (status) => published.push(status as Record<string, unknown>),
    getCodexLaunchState: () => "running",
    schedule: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    cancel: () => {},
    now: () => 60_000,
  });
  publisher.publish({ state: "ready", connectionStatus: "connected", pid: 7 });
  expect(published.length).toBe(1);
  expect(published[0].codexLaunchState).toBe("running");
  expect(publisher.latest()?.pid).toBe(7);
  expect(publisher.isBeating()).toBe(false);
  publisher.startHeartbeat({ getLastRelayActivityAt: () => 1_000 });
  expect(publisher.isBeating()).toBe(true);
  publisher.startHeartbeat({});
  expect(timers.length).toBe(1);
  timers[0]();
  expect(published.length).toBe(2);
  expect(published[1].connectionStatus).toBe("disconnected");
  publisher.stopHeartbeat();
  expect(publisher.isBeating()).toBe(false);
  expect(publisher.latest()?.connectionStatus).toBe("connected");
});

test("heartbeat respects shouldPublish gates", () => {
  const published: Array<Record<string, unknown>> = [];
  const timers: Array<() => void> = [];
  const publisher = createBridgeStatusPublisher({
    onBridgeStatus: (status) => published.push(status as Record<string, unknown>),
    schedule: (callback) => {
      timers.push(callback);
      return 1;
    },
    cancel: () => {},
    now: () => 90_000,
  });
  publisher.publish({ connectionStatus: "connected" });
  publisher.startHeartbeat({ shouldPublish: () => false, getLastRelayActivityAt: () => 0 });
  timers[0]();
  expect(published.length).toBe(1);
  publisher.stopHeartbeat();
});
