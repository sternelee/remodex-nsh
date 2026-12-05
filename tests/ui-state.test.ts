import type { JsonValue } from "../src/core/json";
import { expect, test } from "nsh/test";
import {
  accountRows,
  bridgeDetailRows,
  normalizeThreadList,
  readTurnId,
  recentLogLines,
  shortDeviceId,
  shortSessionId,
  stampLogLine,
  summarizeConnection,
  summarizePairingPayload,
} from "../src/ui/state";
import { previewController, PREVIEW_NOTICE } from "../src/ui/controller";
import { threadMessageLines } from "../src/ui/state";

const NOW = 1_766_000_000_000;

test("connection labels follow the phone's vocabulary", () => {
  expect(summarizeConnection({ encrypted: true, phoneDeviceId: "dev_1234567890abcd" }, NOW)).toEqual({
    label: "End-to-end encrypted",
    tone: "live",
    hint: "Paired with dev_12…abcd",
  });
  expect(summarizeConnection({ encrypted: true }, NOW).hint).toBe(
    "Waiting for the phone's first message",
  );
  expect(summarizeConnection({ connectionStatus: "connected" }, NOW).label).toBe(
    "Secure handshake in progress",
  );
  expect(summarizeConnection({ connectionStatus: "disconnected", lastError: "socket closed" }, NOW)).toEqual({
    label: "Reconnecting securely",
    tone: "reconnecting",
    hint: "Last error: socket closed",
  });
  expect(summarizeConnection({ connectionStatus: "idle" }, NOW).label).toBe("Bridge offline");
  expect(
    summarizeConnection({ connectionStatus: "connected", lastError: "ios_app_update_required" }, NOW),
  ).toEqual({
    label: "Update required",
    tone: "blocked",
    hint: "Update the iPhone app from the App Store to reconnect.",
  });
});

test("identifiers are shortened for display", () => {
  expect(shortDeviceId("dev_1234567890abcdef")).toBe("dev_12…cdef");
  expect(shortDeviceId("dev_short")).toBe("dev_short");
  expect(shortSessionId("abcdefghijklmnop")).toBe("abcdefgh");
  expect(shortSessionId("abc")).toBe("abc");
});

test("detail rows expose relay, codex and encryption state", () => {
  const rows = bridgeDetailRows({
    snapshot: {
      encrypted: true,
      sessionId: "abcdefghijkl",
      codexLaunchState: "starting",
      phoneDeviceId: "dev_1",
    },
    relayUrl: "wss://relay.example",
    displayName: "Studio Mac",
    codexDescription: "codex app-server",
    now: NOW,
    trustedPhoneCount: 0,
  });
  const byLabel = Object.fromEntries(rows.map((row) => [row.label, row]));
  expect(byLabel.Session.value).toBe("abcdefgh");
  expect(byLabel.Relay.value).toBe("wss://relay.example");
  expect(byLabel.Codex.tone).toBe("warn");
  expect(byLabel.Encryption.tone).toBe("good");
  expect(byLabel["Trusted phones"].value).toBe("None yet");
  expect(byLabel["Trusted phones"].tone).toBe("warn");
});

test("pairing payload summaries report the countdown", () => {
  const payload = JSON.stringify({
    v: 2,
    relay: "wss://relay.remodex.dev",
    sessionId: "session-1",
    macDeviceId: "dev_mac",
    macIdentityPublicKey: "pk",
    expiresAt: NOW + 125_000,
    displayName: "Studio Mac",
  });
  expect(summarizePairingPayload(payload, NOW)).toEqual({
    relay: "wss://relay.remodex.dev",
    sessionId: "session-1",
    displayName: "Studio Mac",
    expiresInLabel: "2m 5s",
    expired: false,
  });
  expect(summarizePairingPayload(payload, NOW + 200_000)?.expired).toBe(true);
  expect(summarizePairingPayload("{\"v\":2}", NOW)).toBe(null);
  expect(summarizePairingPayload("not json", NOW)).toBe(null);
  expect(summarizePairingPayload("", NOW)).toBe(null);
});

test("thread lists accept both app-server shapes", () => {
  const fromData = normalizeThreadList(
    {
      data: [
        { id: "t1", title: "Ship the bridge", preview: "Wire the relay", updatedAt: NOW - 120_000, cwd: "/w" },
        { id: "t2", name: "Named only" },
        { title: "no id" },
      ],
    },
    NOW,
  );
  expect(fromData.length).toBe(2);
  expect(fromData[0].title).toBe("Ship the bridge");
  expect(fromData[0].updatedLabel).toBe("2m");
  expect(fromData[1].title).toBe("Named only");
  expect(fromData[1].updatedLabel).toBe("");
  const fromThreads = normalizeThreadList({ threads: [{ id: "t3", preview: "Only a preview" }] }, NOW);
  expect(fromThreads[0].title).toBe("Untitled task");
  expect(normalizeThreadList(null, NOW).length).toBe(0);
});

test("thread reads flatten turns into readable lines", () => {
  const read = {
    thread: {
      id: "t1",
      turns: [
        { items: [{ id: "i1", role: "user", text: "Add a bridge health check" }, { type: "reasoning", text: "Plan" }] },
        { items: [{ id: "i2", role: "assistant", text: "Done: /health added." }, { id: "i3" }] },
      ],
    },
  };
  const lines = threadMessageLines(read as unknown as JsonValue, 10);
  expect(lines.map((line) => line.text)).toEqual(["Add a bridge health check", "Plan", "Done: /health added."]);
  expect(threadMessageLines(read as unknown as JsonValue, 1).map((line) => line.text)).toEqual(["Done: /health added."]);
  expect(threadMessageLines({ thread: { preview: "Only a preview" } }, 5)[0].text).toBe("Only a preview");
  expect(threadMessageLines(null, 5).length).toBe(0);
  expect(threadMessageLines(read as unknown as JsonValue, 0).length).toBe(0);
});

test("account rows map status to plain labels", () => {
  expect(accountRows(null)[0].value).toBe("Not reported yet");
  const signedIn = accountRows({ status: "authenticated", email: "a@b.c", planType: "plus" });
  expect(signedIn.map((row) => row.value)).toEqual(["Signed in", "a@b.c", "plus"]);
  expect(accountRows({ status: "expired" })[0].tone).toBe("warn");
});

test("log helpers keep the newest lines", () => {
  expect(recentLogLines(["a", "b", "c"], 2)).toEqual(["b", "c"]);
  expect(recentLogLines(["a"], 0)).toEqual([]);
  expect(stampLogLine("relay connected", NOW)).toMatch(/^\d{2}:\d{2}:\d{2}  relay connected$/);
});

test("preview controller exposes deterministic sample state", async () => {
  const controller = previewController();
  expect(controller.live).toBe(false);
  expect(PREVIEW_NOTICE).toContain("preview");
  const threads = await controller.listThreads();
  expect(threads.length).toBe(2);
  // Mutating the returned list must not leak back into the controller.
  threads[0].title = "changed";
  expect((await controller.listThreads())[0].title).toBe("Refactor the secure transport");
  await controller.updateSettings({ displayName: "Renamed" });
  expect(controller.settings().displayName).toBe("Renamed");
  expect(controller.logLines().length).toBe(2);
  let rejected = false;
  await controller.request("thread/list").catch(() => {
    rejected = true;
  });
  expect(rejected).toBe(true);
  expect(summarizePairingPayload(controller.pairingPayloadText(), NOW)?.sessionId).toBe("previewsession");
});

test("turn ids are read from either result shape", () => {
  expect(readTurnId({ turnId: " a " })).toBe("a");
  expect(readTurnId({ turn: { id: "turn-7" } })).toBe("turn-7");
  expect(readTurnId({ turn: {} })).toBe(null);
  expect(readTurnId(null)).toBe(null);
});
