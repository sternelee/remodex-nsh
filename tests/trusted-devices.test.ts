import { expect, test } from "nsh/test";
import { revokeSummary, trustedDeviceRows } from "../src/bridge/trusted-devices";

const fingerprintOf = (publicKey: string): string => `FP:${publicKey.slice(0, 4)}`;

test("paired devices come back sorted with the live one marked", () => {
  const rows = trustedDeviceRows(
    { "dev_b": "bbbb-key", "dev_a": "aaaa-key", "dev_c": "" },
    { connectedDeviceId: "dev_b", fingerprintOf },
  );
  expect(rows.map((row) => row.deviceId)).toEqual(["dev_a", "dev_b"]);
  expect(rows[0].connected).toBe(false);
  expect(rows[1].connected).toBe(true);
  expect(rows[1].fingerprint).toBe("FP:bbbb");
});

test("a paired device list with no live channel marks nothing", () => {
  const rows = trustedDeviceRows({ "dev_a": "aaaa-key" }, { connectedDeviceId: null, fingerprintOf });
  expect(rows.length).toBe(1);
  expect(rows[0].connected).toBe(false);
});

test("blank device ids are dropped", () => {
  const rows = trustedDeviceRows({ " ": "key", "dev_a": "aaaa-key" }, { fingerprintOf });
  expect(rows.map((row) => row.deviceId)).toEqual(["dev_a"]);
});

test("revoking says whether the phone was actually cut off", () => {
  expect(revokeSummary({ forgotten: false, connected: false })).toBe(
    "That device is no longer paired.",
  );
  expect(revokeSummary({ forgotten: true, connected: true })).toContain("cut it off");
  expect(revokeSummary({ forgotten: true, connected: false })).toContain("scan a new pairing code");
});
