// Byte-level helpers shared by the secure transport, relay protocol and codex
// app-server framing. Everything here is pure and synchronous so it can run in
// headless tests and on device without a host adapter.

export type Bytes = Uint8Array;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function utf8(value: string): Bytes {
  return encoder.encode(value);
}

export function fromUtf8(bytes: Bytes): string {
  return decoder.decode(bytes);
}

export function concatBytes(...parts: (Bytes | number[])[]): Bytes {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function bytesEqual(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

export function toHex(bytes: Bytes): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function fromHex(value: string): Bytes {
  const clean = value.trim();
  if (clean.length % 2 !== 0) throw new Error("hex string has an odd length");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const byte = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) throw new Error(`invalid hex byte at ${i * 2}`);
    out[i] = byte;
  }
  return out;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function toBase64(bytes: Bytes): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      BASE64_ALPHABET[(n >> 18) & 63] +
      BASE64_ALPHABET[(n >> 12) & 63] +
      BASE64_ALPHABET[(n >> 6) & 63] +
      BASE64_ALPHABET[n & 63];
  }
  const remaining = bytes.length - i;
  if (remaining === 1) {
    const n = bytes[i] << 16;
    out += BASE64_ALPHABET[(n >> 18) & 63] + BASE64_ALPHABET[(n >> 12) & 63] + "==";
  } else if (remaining === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out +=
      BASE64_ALPHABET[(n >> 18) & 63] +
      BASE64_ALPHABET[(n >> 12) & 63] +
      BASE64_ALPHABET[(n >> 6) & 63] +
      "=";
  }
  return out;
}

const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) table[BASE64_ALPHABET.charCodeAt(i)] = i;
  table["-".charCodeAt(0)] = 62;
  table["_".charCodeAt(0)] = 63;
  return table;
})();

export function fromBase64(value: string): Bytes {
  const clean = value.trim().replace(/\s+/g, "").replace(/=+$/, "");
  if (!clean) return new Uint8Array(0);
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const code = clean.charCodeAt(i);
    const v = code < 128 ? BASE64_LOOKUP[code] : -1;
    if (v < 0) throw new Error(`invalid base64 character at ${i}`);
    buffer = ((buffer << 6) | v) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (buffer >> bits) & 255;
    }
  }
  return out.subarray(0, o);
}

/** Base64 of the raw key material, the wire format used by the handshake. */
export function encodePublicKey(bytes: Bytes): string {
  return toBase64(bytes);
}

export function decodePublicKey(value: unknown): Bytes | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const bytes = fromBase64(value);
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}

const NONCE_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

export function randomId(length: number, alphabet = NONCE_ALPHABET): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const byte of bytes) out += alphabet[byte % alphabet.length];
  return out;
}

export function randomBytes(length: number): Bytes {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function uint32BE(value: number): Bytes {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, false);
  return out;
}

export function uint64BE(value: number): Bytes {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  const big = BigInt(Math.max(0, Math.floor(value)));
  view.setBigUint64(0, big, false);
  return out;
}

export function lengthPrefixed(bytes: Bytes): Bytes {
  return concatBytes(uint32BE(bytes.length), bytes);
}

export function lengthPrefixedUtf8(value: string): Bytes {
  return lengthPrefixed(utf8(value));
}

export function sha256(...parts: Bytes[]): Bytes {
  const digest = crypto.createHash("sha256");
  for (const part of parts) digest.update(part);
  return digest.digest();
}

/** 12-byte AES-GCM nonce: byte 0 encodes the sender, bytes 1..11 a big-endian counter. */
export function buildAesNonce(senderByte: number, counter: number): Bytes {
  const nonce = new Uint8Array(12);
  nonce[0] = senderByte;
  let value = BigInt(Math.max(0, Math.floor(counter)));
  for (let index = 11; index >= 1; index -= 1) {
    nonce[index] = Number(value & 0xffn);
    value >>= 8n;
  }
  return nonce;
}
