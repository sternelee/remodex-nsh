import { expect, test } from "nsh/test";
import {
  bridgeInfoFrom,
  bridgeInfoRows,
  bridgePlatformLabel,
  bridgeTransportLabel,
  bridgeUpdateHint,
  compareVersions,
} from "../src/ui/phone-bridge";

test("an account snapshot fills the bridge card", () => {
  const info = bridgeInfoFrom({
    status: "authenticated",
    bridgeVersion: "2.4.0",
    bridgeLatestVersion: "2.4.0",
    hostPlatform: "darwin",
    codexTransportMode: "endpoint",
  });
  expect(info.bridgeVersion).toBe("2.4.0");
  expect(info.updateAvailable).toBe(false);
  expect(bridgePlatformLabel(info.hostPlatform)).toBe("macOS");
  expect(bridgeTransportLabel(info.transportMode)).toBe("Codex app-server");
  expect(bridgeInfoRows(info)).toEqual([
    { label: "Bridge", value: "2.4.0" },
    { label: "Latest", value: "2.4.0" },
    { label: "Host", value: "macOS" },
    { label: "Codex", value: "Codex app-server" },
  ]);
});

test("a newer release is called out with guidance", () => {
  const info = bridgeInfoFrom({ bridgeVersion: "2.3.9", bridgeLatestVersion: "2.4.1" });
  expect(info.updateAvailable).toBe(true);
  const rows = bridgeInfoRows(info);
  expect(rows[rows.length - 1]).toEqual({ label: "Update", value: "Bridge 2.4.1 is available" });
  expect(bridgeUpdateHint(info)).toContain("2.4.1");
  expect(bridgeUpdateHint(bridgeInfoFrom({}))).toContain("installed on the Mac");
});

test("a nested account object is read the same way", () => {
  const info = bridgeInfoFrom({ account: { bridge_version: "1.9.2", host_platform: "linux" } });
  expect(info.bridgeVersion).toBe("1.9.2");
  expect(bridgePlatformLabel(info.hostPlatform)).toBe("Linux");
});

test("missing or malformed fields degrade instead of throwing", () => {
  expect(bridgeInfoFrom(null).bridgeVersion).toBe(null);
  expect(bridgeInfoFrom("nope").latestVersion).toBe(null);
  expect(bridgeInfoFrom({ bridgeVersion: "   " }).bridgeVersion).toBe(null);
  expect(bridgePlatformLabel(null)).toBe("Unknown host");
  expect(bridgePlatformLabel("plan9")).toBe("plan9");
  expect(bridgeTransportLabel(null)).toBe("Unknown");
  expect(bridgeTransportLabel("opencode")).toBe("OpenCode");
});

test("versions compare numerically, not as strings", () => {
  expect(compareVersions("2.10.0", "2.9.9")).toBe(1);
  expect(compareVersions("v2.4", "2.4.0")).toBe(0);
  expect(compareVersions("2.3.0", "2.4.0")).toBe(-1);
  expect(compareVersions("2.4.0-beta.1", "2.4.0")).toBe(0);
});
