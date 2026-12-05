// Proves the Rust backend and the WebCrypto reference backend agree, and that
// the whole secure transport works when the shipped (Rust) backend is active.

import { expect, test } from "nsh/test";
import { fromHex, fromUtf8, sha256, toBase64, toHex, utf8 } from "../src/core/encoding";
import {
  HANDSHAKE_MODE_QR_BOOTSTRAP,
  type PairingPayload,
  type ServerHello,
} from "../src/secure/protocol";
import {
  getSecureBackend,
  resetSecureBackend,
  setSecureBackend,
  webCryptoBackend,
  type SecureBackend,
} from "../src/secure/backend";
import { rustBackend, rustTranscriptHex } from "../src/secure/rust-backend";
import { MacSecureTransport, MemoryTrustedPhoneStore } from "../src/secure/mac";
import { createPhoneChannel, finishPhoneHandshake, startPhoneHandshake } from "../src/secure/phone";
import { generateIdentityKeyPair, importIdentity } from "../src/secure/keys";

const SESSION_ID = "session-rust123";
const MAC_DEVICE_ID = "mac-rust-1";
const PHONE_DEVICE_ID = "phone-rust-1";
const FIXED_NOW = 1_900_000_000_000;

const KEY = fromHex("00112233445566778899aabbccddeeff".repeat(2));
const SALTS = utf8("transcript-salt");
const SALTS2 = fromHex("ff00".repeat(16));
const SECRET = SALTS2;

test("rust backend exposes the interface the bridge expects", () => {
  const rust: SecureBackend = rustBackend;
  expect(rust.name).toBe("rust");
  expect(typeof rust.sha256).toBe("function");
  expect(getSecureBackend().name).toBe("webcrypto");
});

test("sha256, nonce and framing match the reference backend", () => {
  const payload = utf8("remodex-e2ee-v1");
  expect(toHex(rustBackend.sha256(payload))).toEqual(toHex(webCryptoBackend.sha256(payload)));

  for (const counter of [0, 1, 7, 258, 65_537]) {
    expect(toHex(rustBackend.aesNonce("mac", counter))).toEqual(toHex(webCryptoBackend.aesNonce("mac", counter)));
    expect(toHex(rustBackend.aesNonce("iphone", counter))).toEqual(toHex(webCryptoBackend.aesNonce("iphone", counter)));
  }

  const fields = [
    utf8("remodex-e2ee-v1"),
    utf8("session-rust123"),
    utf8("2"),
    utf8("qr_bootstrap"),
    utf8("1"),
    utf8(""),
    utf8("phone-rust-1"),
  ];
  expect(rustTranscriptHex(fields)).toEqual(toHex(webCryptoBackend.frameTranscript(fields)));
  expect(toHex(rustBackend.frameTranscript([]))).toEqual("");
});

test("hkdf derives identical session keys", async () => {
  const info = "remodex-e2ee-v1|session|mac|phone|1|phoneToMac";
  const rust = await rustBackend.hkdf(SECRET, SALTS, info, 32);
  const reference = await webCryptoBackend.hkdf(SECRET, SALTS, info, 32);
  expect(toHex(rust)).toEqual(toHex(reference));
  expect(rust.length).toBe(32);

  let message = "";
  try {
    await rustBackend.hkdf(SECRET, SALTS, info, 64);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toEqual("remodex-native derives 32-byte keys, not 64.");
});

test("AES-256-GCM seal/open is byte-identical and cross-compatible", async () => {
  const nonce = rustBackend.aesNonce("iphone", 3);
  const plaintext = utf8(JSON.stringify({ payloadText: "{\"jsonrpc\":\"2.0\",\"method\":\"thread/list\"}" }));

  const rustSealed = await rustBackend.seal(KEY, nonce, plaintext);
  const referenceSealed = await webCryptoBackend.seal(KEY, nonce, plaintext);
  expect(toHex(rustSealed.ciphertext)).toEqual(toHex(referenceSealed.ciphertext));
  expect(toHex(rustSealed.tag)).toEqual(toHex(referenceSealed.tag));

  // Rust decrypts what WebCrypto produced, and the other way round.
  const viaRust = await rustBackend.open(KEY, nonce, referenceSealed.ciphertext, referenceSealed.tag);
  expect(viaRust === null ? "" : toHex(viaRust)).toEqual(toHex(plaintext));
  const viaReference = await webCryptoBackend.open(KEY, nonce, rustSealed.ciphertext, rustSealed.tag);
  expect(viaReference === null ? "" : toHex(viaReference)).toEqual(toHex(plaintext));

  // Tampering and a wrong nonce fail closed.
  expect(await rustBackend.open(KEY, nonce, rustSealed.ciphertext, new Uint8Array(16))).toBe(null);
  expect(await rustBackend.open(KEY, rustBackend.aesNonce("iphone", 4), rustSealed.ciphertext, rustSealed.tag)).toBe(null);
});

interface Fixture {
  pairing: PairingPayload;
  transport: MacSecureTransport;
  phoneIdentity: Awaited<ReturnType<typeof importIdentity>>;
  phoneNonce: Uint8Array;
  phoneEphemeral: Awaited<ReturnType<typeof import("../src/secure/keys").generateEphemeralKeyPair>>;
}

async function createFixture(backend: SecureBackend): Promise<Fixture & { keys: { phoneToMac: string; macToPhone: string } }> {
  setSecureBackend(backend);
  const macKeys = await generateIdentityKeyPair();
  const phoneKeys = await generateIdentityKeyPair();
  const macIdentity = await importIdentity(macKeys.stored, MAC_DEVICE_ID);
  const phoneIdentity = await importIdentity(phoneKeys.stored, PHONE_DEVICE_ID);
  const transport = new MacSecureTransport({
    sessionId: SESSION_ID,
    macDeviceId: MAC_DEVICE_ID,
    identity: macIdentity,
    displayName: "Rust Mac",
    now: () => FIXED_NOW,
    trustedPhones: new MemoryTrustedPhoneStore(),
  });
  const pairing = transport.createPairingPayload("wss://relay.example.com");
  const { generateEphemeralKeyPair } = await import("../src/secure/keys");
  const fixture = {
    pairing,
    transport,
    phoneIdentity,
    phoneNonce: new Uint8Array(32).fill(5),
    phoneEphemeral: await generateEphemeralKeyPair(),
    keys: { phoneToMac: "", macToPhone: "" },
  };
  return fixture;
}

async function handshake(fixture: Fixture) {
  const pending = await startPhoneHandshake({
    pairing: fixture.pairing,
    identity: fixture.phoneIdentity,
    phoneDeviceId: PHONE_DEVICE_ID,
    handshakeMode: HANDSHAKE_MODE_QR_BOOTSTRAP,
    clientNonce: fixture.phoneNonce,
    ephemeral: fixture.phoneEphemeral,
  });
  const hello = await fixture.transport.handleIncoming(JSON.stringify(pending.clientHello));
  const serverHello = JSON.parse(hello.replies[0]) as ServerHello;
  const completed = await finishPhoneHandshake(pending, serverHello, fixture.phoneIdentity, FIXED_NOW);
  const auth = await fixture.transport.handleIncoming(JSON.stringify(completed.clientAuth));
  expect(JSON.parse(auth.replies[0]).kind).toBe("secureReady");
  return { completed, channel: createPhoneChannel(completed) };
}

test("handshake under the rust backend produces 32-byte keys and secureReady", async () => {
  const rust = await createFixture(rustBackend);
  const rustHandshake = await handshake(rust);
  const keys = toHex(rustHandshake.completed.keys.phoneToMacKey);
  expect(keys.length).toBe(64);
  expect(toHex(rustHandshake.completed.keys.macToPhoneKey).length).toBe(64);
  expect(toHex(rustHandshake.completed.keys.phoneToMacKey)).not.toBe(
    toHex(rustHandshake.completed.keys.macToPhoneKey),
  );
  expect(rustHandshake.completed.keyEpoch).toBe(1);
  expect(rustHandshake.completed.bridgeReplayEpoch.length).toBe(32);
  // The same handshake under WebCrypto still round-trips: the backend only
  // supplies primitives, never protocol state.
  resetSecureBackend();
  const reference = await createFixture(webCryptoBackend);
  const referenceHandshake = await handshake(reference);
  expect(toHex(referenceHandshake.completed.keys.phoneToMacKey).length).toBe(64);
  resetSecureBackend();
});

test("frames encrypted by rust decrypt on the reference backend and vice versa", async () => {
  const rust = await createFixture(rustBackend);
  const rustHandshake = await handshake(rust);

  // Mac side (rust) sends two frames; collect them from the transport.
  const macFrame = await rust.transport.queueOutbound(JSON.stringify({ jsonrpc: "2.0", method: "thread/list" }));
  expect(macFrame === null).toBe(true); // not resumed yet: buffered, not live

  const resume = await rust.transport.handleIncoming(JSON.stringify({
    kind: "resumeState",
    sessionId: SESSION_ID,
    keyEpoch: rustHandshake.completed.keyEpoch,
    lastAppliedBridgeOutboundSeq: 0,
    bridgeReplayEpoch: rustHandshake.completed.bridgeReplayEpoch,
  }));
  const frames = resume.replies.map((reply) => JSON.parse(reply));
  expect(frames.every((frame) => frame.kind === "encryptedEnvelope")).toBe(true);

  // Swap to WebCrypto *after* the keys exist: opening still works because the
  // keys are raw bytes and both backends implement the same GCM contract.
  resetSecureBackend();
  const first = frames[0] as {
    ciphertext: string;
    tag: string;
    counter: number;
  };
  const opened = await webCryptoBackend.open(
    rustHandshake.completed.keys.macToPhoneKey,
    webCryptoBackend.aesNonce("mac", first.counter),
    fromBytes(first.ciphertext),
    fromBytes(first.tag),
  );
  expect(opened === null ? "" : fromUtf8(opened)).toContain("thread/list");

  // And back: a phone frame sealed by WebCrypto opens through Rust.
  setSecureBackend(webCryptoBackend);
  const phoneFrame = await rustHandshake.channel.encryptText(JSON.stringify({ id: 1, method: "ping" }));
  resetSecureBackend();
  const inbound = await rust.transport.handleIncoming(JSON.stringify(phoneFrame));
  expect(inbound.applicationMessages.length).toBe(1);
  expect(JSON.stringify(inbound.applicationMessages[0])).toContain("ping");
});

function fromBytes(base64: string): Uint8Array {
  // Envelope fields are base64, not hex.
  const raw = fromBase64OrThrow(base64);
  return raw;
}

function fromBase64OrThrow(value: string): Uint8Array {
  const decoded = atob(value);
  const out = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index += 1) out[index] = decoded.charCodeAt(index);
  return out;
}

test("transcript framing stays length-prefixed with a 32-bit big-endian header", () => {
  const field = new Uint8Array(300).fill(9);
  const framed = rustBackend.frameTranscript([field]);
  expect(framed.length).toBe(304);
  expect(Array.from(framed.subarray(0, 4))).toEqual([0, 0, 1, 44]);
  expect(toHex(framed.subarray(4, 6))).toEqual("0909");
  expect(toBase64(rustBackend.sha256(utf8("remodex")))).toEqual(toBase64(sha256(utf8("remodex"))));
});
