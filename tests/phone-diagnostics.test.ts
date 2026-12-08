import { expect, test } from "nsh/test";
import {
  HOW_IT_WORKS,
  diagnosticsReport,
  relayHostOf,
  shortDeviceId,
} from "../src/ui/phone-diagnostics";

test("device ids are shortened, not hidden or mangled", () => {
  expect(shortDeviceId("dev_1234567890abcdef")).toBe("dev_12…cdef");
  expect(shortDeviceId("dev_short")).toBe("dev_short");
  expect(shortDeviceId("")).toBe("unknown");
  expect(shortDeviceId(null)).toBe("unknown");
});

test("a relay url reduces to its host so no session id travels in a report", () => {
  expect(relayHostOf("wss://relay.remodex.dev/relay/session-secret?role=iphone")).toBe("relay.remodex.dev");
  expect(relayHostOf("https://relay.example.com")).toBe("relay.example.com");
  expect(relayHostOf("ws://127.0.0.1:8787")).toBe("127.0.0.1:8787");
  expect(relayHostOf("")).toBe(null);
  expect(relayHostOf(null)).toBe(null);
});

test("the diagnostics report lists what is known and skips what is not", () => {
  const full = diagnosticsReport({
    appVersion: "4.0.0",
    platform: "ios",
    connectionState: "encrypted",
    phoneDeviceId: "dev_1234567890abcdef",
    macDeviceId: "mac_9999999999999999",
    macDisplayName: "Studio Mac",
    bridgeVersion: "4.0.0",
    codexTransportMode: "local",
    relayUrl: "wss://relay.remodex.dev/relay/abc",
    trustedMacCount: 2,
    lastError: "  ",
  });
  expect(full).toContain("app: 4.0.0");
  expect(full).toContain("connection: encrypted");
  expect(full).toContain("mac: Studio Mac");
  expect(full).toContain("relay: relay.remodex.dev");
  expect(full).toContain("trusted macs: 2");
  // A blank last error is not a line.
  expect(full.includes("last error")).toBe(false);
  // The session id in the relay URL must not survive.
  expect(full.includes("abc")).toBe(false);

  // Without a nickname the Mac is still identifiable by its device id.
  const bare = diagnosticsReport({
    appVersion: "4.0.0",
    platform: "ios",
    connectionState: "unpaired",
    phoneDeviceId: null,
    macDeviceId: "mac_9999999999999999",
    macDisplayName: null,
    bridgeVersion: null,
    codexTransportMode: null,
    relayUrl: null,
    trustedMacCount: 0,
    lastError: "relay closed (4002)",
  });
  expect(bare).toContain("mac: mac_99…9999");
  expect(bare).toContain("last error: relay closed (4002)");
  expect(bare).toContain("trusted macs: 0");
  // Unknowns are dropped instead of printed as "unknown".
  expect(bare.includes("phone:")).toBe(false);
  expect(bare.includes("bridge:")).toBe(false);
});

test("the explainer says where the code runs and who can read it", () => {
  expect(HOW_IT_WORKS.length).toBe(3);
  expect(HOW_IT_WORKS.join(" ")).toContain("end to end");
  expect(HOW_IT_WORKS.join(" ")).toContain("no cloud copy");
});
