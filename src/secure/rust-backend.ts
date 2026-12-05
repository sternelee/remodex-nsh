// The Rust backend: `ext/remodex-native` behind the `SecureBackend` interface.
//
// The crate owns base64/hex, the length-prefixed transcript framing, the GCM
// nonce layout, HKDF-SHA256 and AES-256-GCM. Importing this module is what makes
// the desktop bridge encrypt with Rust rather than WebCrypto; the WebCrypto
// backend stays as the reference implementation the tests compare against.

import { AeadKey, Codec, Gateway } from "remodex-native";

import { fromHex, toHex } from "../core/encoding";
import type { SealedBox, SecureBackend } from "./backend";

export const rustBackend: SecureBackend = {
  name: "rust",
  sha256(bytes) {
    return Codec.sha256(bytes);
  },
  aesNonce(sender, counter) {
    return Codec.aesNonce(counter, sender);
  },
  async hkdf(secret, salt, info, length) {
    if (length !== 32) {
      // HKDF-Expand is size-agnostic; the crate exposes the 32-byte session
      // keys Remodex uses. Longer requests are rejected loudly instead of
      // silently truncated.
      throw new Error(`remodex-native derives 32-byte keys, not ${length}.`);
    }
    return fromHex(Gateway.hkdfHex(secret, salt, info));
  },
  async seal(key, nonce, plaintext) {
    const cipher = new AeadKey(key);
    const sealed = cipher.seal(nonce, plaintext);
    if (sealed.length < 16) throw new Error("remodex-native failed to seal the payload.");
    const split = sealed.length - 16;
    return {
      ciphertext: sealed.subarray(0, split),
      tag: sealed.subarray(split),
    };
  },
  async open(key, nonce, ciphertext, tag) {
    const sealed = new Uint8Array(ciphertext.length + tag.length);
    sealed.set(ciphertext, 0);
    sealed.set(tag, ciphertext.length);
    const plain = new AeadKey(key).open(nonce, sealed);
    return plain.length === 0 ? null : plain;
  },
  frameTranscript(fields) {
    // The crate's `transcript` expects already length-prefixed fields; build
    // each prefix here so the framing loop itself stays in Rust.
    return Codec.transcript(fields.map((field) => Codec.lengthPrefixed(field)));
  },
};

/** Reports the Rust framing inputs/output for diagnostics and parity tests. */
export function rustTranscriptHex(fields: Uint8Array[]): string {
  return toHex(rustBackend.frameTranscript(fields));
}

/** A `SealedBox` from a sealed buffer (`ciphertext || tag`). */
export function splitSealed(sealed: Uint8Array): SealedBox {
  const split = sealed.length - 16;
  return { ciphertext: sealed.subarray(0, split), tag: sealed.subarray(split) };
}
