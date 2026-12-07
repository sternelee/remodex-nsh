// What a scanned code is, and what to say when a scan ends without one.

import { expect, test } from "nsh/test";

import { toBase64, utf8 } from "../src/core/encoding";
import { PAIRING_QR_VERSION, type PairingPayload } from "../src/secure/protocol";
import {
  PAIRING_CODE_PREFIX,
  normalizeShortCode,
  payloadTextOf,
  readPairingCode,
  scanFailureCode,
  scanFailureMessage,
} from "../src/ui/phone-scan";

const NOW = 1_700_000_000_000;

function payload(overrides: Partial<PairingPayload> = {}): PairingPayload {
  return {
    v: PAIRING_QR_VERSION,
    relay: "wss://relay.test",
    sessionId: "session_scan",
    macDeviceId: "dev_mac_scan",
    macIdentityPublicKey: "mac-key",
    expiresAt: NOW + 60_000,
    displayName: "Studio Mac",
    ...overrides,
  };
}

test("a payload the bridge prints is read as it stands", () => {
  const text = JSON.stringify(payload());
  const read = readPairingCode(text, NOW);
  expect(read.kind).toBe("payload");
  if (read.kind !== "payload") return;
  expect(read.text).toBe(text);
  expect(read.payload.sessionId).toBe("session_scan");
});

test("the paste-friendly token decodes back into the same payload", () => {
  const text = JSON.stringify(payload());
  const token = PAIRING_CODE_PREFIX + toBase64(utf8(text));
  const read = readPairingCode(token, NOW);
  expect(read.kind).toBe("payload");
  if (read.kind !== "payload") return;
  expect(read.text).toBe(text);
});

test("a token broken by line breaks and dashes still decodes", () => {
  const token = PAIRING_CODE_PREFIX + toBase64(utf8(JSON.stringify(payload())));
  const wrapped = `${token.slice(0, 12)}-\n ${token.slice(12)}`;
  expect(readPairingCode(wrapped, NOW).kind).toBe("payload");
});

test("the eight-character code beside the QR is its own answer", () => {
  const read = readPairingCode("abcd-efgh", NOW);
  expect(read.kind).toBe("shortCode");
  if (read.kind !== "shortCode") return;
  expect(read.code).toBe("ABCDEFGH");
  expect(normalizeShortCode("  a b c d e f g h  ")).toBe("ABCDEFGH");
});

test("an expired code says to generate a new one", () => {
  const read = readPairingCode(JSON.stringify(payload({ expiresAt: NOW - 1 })), NOW);
  expect(read.kind).toBe("error");
  if (read.kind !== "error") return;
  expect(read.message).toContain("expired");
});

test("a bridge of another version is told to update, not to keep trying", () => {
  const newer = readPairingCode(JSON.stringify(payload({ v: PAIRING_QR_VERSION + 1 })), NOW);
  expect(newer.kind).toBe("updateRequired");
  // A payload from before this app: it names a relay and a session, nothing else.
  const older = readPairingCode(JSON.stringify({ relay: "wss://relay.test", sessionId: "s" }), NOW);
  expect(older.kind).toBe("updateRequired");
});

test("a code that is not a pairing code at all is refused", () => {
  expect(readPairingCode("https://example.com", NOW).kind).toBe("error");
  expect(readPairingCode("", NOW).kind).toBe("error");
  expect(readPairingCode(`${PAIRING_CODE_PREFIX}not base64!!`, NOW).kind).toBe("error");
  const missing = readPairingCode(JSON.stringify(payload({ relay: "" })), NOW);
  expect(missing.kind).toBe("error");
  if (missing.kind !== "error") return;
  expect(missing.message).toContain("relay");
});

test("payloadTextOf leaves text that carries no prefix alone", () => {
  expect(payloadTextOf(" hello ")).toBe("hello");
  expect(payloadTextOf(PAIRING_CODE_PREFIX)).toBe(null);
});

test("a refused camera is a sentence; a closed scanner is silent", () => {
  const denied = Object.assign(new Error("the user denied access"), { code: "EACCES" });
  expect(scanFailureCode(denied)).toBe("EACCES");
  expect(scanFailureMessage(denied)).toContain("Allow it in Settings");
  const cancelled = Object.assign(new Error("the user closed the scanner"), { code: "ECANCELED" });
  expect(scanFailureMessage(cancelled)).toBe("");
  const unavailable = Object.assign(new Error("no camera"), {
    code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  });
  expect(scanFailureMessage(unavailable)).toContain("Paste the pairing payload");
  expect(scanFailureMessage(new Error("the camera did not start"))).toBe("the camera did not start");
  expect(scanFailureCode("nonsense")).toBe("");
});
