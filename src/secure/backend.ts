// The crypto backend boundary.
//
// Remodex encrypts every application frame, so the primitives on that path are
// pluggable: the WebCrypto backend is the reference implementation (and the one
// the Node interop harness can run), while the shipped desktop bridge installs
// the Rust backend from `ext/remodex-native` at startup. Both must produce
// byte-identical output; `tests/secure-backend.test.ts` enforces that.

import { buildAesNonce, sha256, toHex, fromHex } from "../core/encoding";

export interface SealedBox {
  ciphertext: Uint8Array;
  tag: Uint8Array;
}

/**
 * Everything the secure transport needs from its crypto provider.
 *
 * `hkdf` returns `length` bytes; `aesNonce` builds the 12-byte GCM nonce;
 * `seal`/`open` split the GCM tag from the ciphertext because Remodex sends the
 * tag as its own base64 field.
 */
export interface SecureBackend {
  readonly name: string;
  sha256(bytes: Uint8Array): Uint8Array;
  aesNonce(sender: "mac" | "iphone", counter: number): Uint8Array;
  hkdf(secret: Uint8Array, salt: Uint8Array, info: string, length: number): Promise<Uint8Array>;
  seal(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array): Promise<SealedBox>;
  open(
    key: Uint8Array,
    nonce: Uint8Array,
    ciphertext: Uint8Array,
    tag: Uint8Array,
  ): Promise<Uint8Array | null>;
  /** Length-prefixed transcript framing for the 14 handshake fields. */
  frameTranscript(fields: Uint8Array[]): Uint8Array;
}

/** WebCrypto: the reference implementation every other backend is checked against. */
export const webCryptoBackend: SecureBackend = {
  name: "webcrypto",
  sha256,
  aesNonce(sender, counter) {
    return buildAesNonce(sender === "mac" ? 1 : 2, counter);
  },
  async hkdf(secret, salt, info, length) {
    const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info: new TextEncoder().encode(info) },
      key,
      length * 8,
    );
    return new Uint8Array(bits);
  },
  async seal(key, nonce, plaintext) {
    const cryptoKey = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, cryptoKey, plaintext),
    );
    return {
      ciphertext: sealed.subarray(0, sealed.length - 16),
      tag: sealed.subarray(sealed.length - 16),
    };
  },
  async open(key, nonce, ciphertext, tag) {
    try {
      const cryptoKey = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
      const sealed = new Uint8Array(ciphertext.length + tag.length);
      sealed.set(ciphertext, 0);
      sealed.set(tag, ciphertext.length);
      return new Uint8Array(
        await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, cryptoKey, sealed),
      );
    } catch {
      return null;
    }
  },
  frameTranscript(fields) {
    const chunks: Uint8Array[] = [];
    for (const field of fields) {
      const header = new Uint8Array(4);
      const view = new DataView(header.buffer);
      view.setUint32(0, field.length, false);
      chunks.push(header, field);
    }
    return concat(chunks);
  },
};

function concat(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

let active: SecureBackend = webCryptoBackend;

/** Swaps the backend for this process (desktop entry points install Rust). */
export function setSecureBackend(backend: SecureBackend): void {
  active = backend;
}

/** The backend in force: WebCrypto unless the app installed Rust. */
export function getSecureBackend(): SecureBackend {
  return active;
}

/** Restores the reference backend; tests use this to stay hermetic. */
export function resetSecureBackend(): void {
  active = webCryptoBackend;
}

/** Hex helpers shared by the parity tests. */
export function sealedHex(box: SealedBox): { ciphertext: string; tag: string } {
  return { ciphertext: toHex(box.ciphertext), tag: toHex(box.tag) };
}

/** Parses a hex pair back into a `SealedBox`. */
export function sealedFromHex(ciphertext: string, tag: string): SealedBox {
  return { ciphertext: fromHex(ciphertext), tag: fromHex(tag) };
}
