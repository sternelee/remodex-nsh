import { expect, test } from "nsh/test";
import {
  buildAesNonce,
  bytesEqual,
  concatBytes,
  decodePublicKey,
  encodePublicKey,
  fromBase64,
  fromHex,
  fromUtf8,
  lengthPrefixed,
  lengthPrefixedUtf8,
  randomId,
  sha256,
  toBase64,
  toHex,
  uint32BE,
  utf8,
} from "../src/core/encoding";

test("base64 roundtrip matches btoa for raw bytes", () => {
  const samples = [new Uint8Array(0), utf8("a"), utf8("ab"), utf8("abc"), utf8("hello world"), fromHex("00ff10")];
  for (const sample of samples) {
    const encoded = toBase64(sample);
    expect(encoded).toBe(btoa(String.fromCharCode(...sample)));
    expect(bytesEqual(fromBase64(encoded), sample)).toBe(true);
  }
});

test("base64 decodes url-safe alphabet and public keys stay 32 bytes", () => {
  const raw = fromHex("".padEnd(64, "ab"));
  const encoded = encodePublicKey(raw);
  expect(decodePublicKey(encoded)?.length).toBe(32);
  expect(decodePublicKey("short")).toBe(null);
  expect(decodePublicKey("!!!")).toBe(null);
  const urlSafe = encoded.replace(/\+/g, "-").replace(/\//g, "_");
  expect(fromBase64(urlSafe).length).toBe(32);
});

test("length prefixes are big-endian uint32", () => {
  expect(Array.from(uint32BE(1))).toEqual([0, 0, 0, 1]);
  expect(Array.from(uint32BE(258))).toEqual([0, 0, 1, 2]);
  const framed = lengthPrefixedUtf8("mac");
  expect(framed.length).toBe(7);
  expect(fromUtf8(framed.subarray(4))).toBe("mac");
});

test("aes nonce encodes direction byte and 11-byte counter", () => {
  expect(Array.from(buildAesNonce(1, 0))).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  expect(Array.from(buildAesNonce(2, 1))).toEqual([2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  expect(Array.from(buildAesNonce(2, 258))).toEqual([2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2]);
  expect(Array.from(buildAesNonce(1, 0x1234))).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x12, 0x34]);
});

test("concat, hex and sha256 agree with known vectors", () => {
  const combined = concatBytes(utf8("ab"), utf8("cd"));
  expect(fromUtf8(combined)).toBe("abcd");
  expect(toHex(sha256(utf8("abc")))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  expect(lengthPrefixed(combined).length).toBe(8);
  expect(randomId(12).length).toBe(12);
});
