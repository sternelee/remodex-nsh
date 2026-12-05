import { expect, test } from "nsh/test";
import { fromUtf8, toBase64, utf8 } from "../src/core/encoding";
import {
  HANDSHAKE_MODE_QR_BOOTSTRAP,
  HANDSHAKE_MODE_TRUSTED_RECONNECT,
  SECURE_PROTOCOL_VERSION,
  type ClientHello,
  type EncryptedEnvelope,
  type PairingPayload,
  type ServerHello,
} from "../src/secure/protocol";
import { MacSecureTransport, MemoryTrustedPhoneStore } from "../src/secure/mac";
import {
  createPhoneChannel,
  finishPhoneHandshake,
  startPhoneHandshake,
  type CompletedPhoneHandshake,
  type SecureChannel,
} from "../src/secure/phone";
import {
  generateIdentityKeyPair,
  generateEphemeralKeyPair,
  importIdentity,
  type IdentityWithKey,
  type EphemeralKeyPair,
} from "../src/secure/keys";

const SESSION_ID = "session-abc123";
const MAC_DEVICE_ID = "mac-device-1";
const PHONE_DEVICE_ID = "phone-device-1";
const FIXED_NOW = 1_900_000_000_000;

interface Fixture {
  macIdentity: IdentityWithKey;
  phoneIdentity: IdentityWithKey;
  pairing: PairingPayload;
  transport: MacSecureTransport;
  phoneNonce: Uint8Array;
  phoneEphemeral: EphemeralKeyPair;
}

async function createFixture(): Promise<Fixture> {
  const macKeys = await generateIdentityKeyPair();
  const phoneKeys = await generateIdentityKeyPair();
  const macIdentity = await importIdentity(macKeys.stored, MAC_DEVICE_ID);
  const phoneIdentity = await importIdentity(phoneKeys.stored, PHONE_DEVICE_ID);
  const transport = new MacSecureTransport({
    sessionId: SESSION_ID,
    macDeviceId: MAC_DEVICE_ID,
    identity: macIdentity,
    displayName: "Studio Mac",
    now: () => FIXED_NOW,
    trustedPhones: new MemoryTrustedPhoneStore(),
  });
  const pairing = transport.createPairingPayload("wss://relay.example.com");
  return {
    macIdentity,
    phoneIdentity,
    pairing,
    transport,
    phoneNonce: new Uint8Array(32).fill(7),
    phoneEphemeral: await generateEphemeralKeyPair(),
  };
}

async function completeHandshake(
  fixture: Fixture,
  mode: typeof HANDSHAKE_MODE_QR_BOOTSTRAP | typeof HANDSHAKE_MODE_TRUSTED_RECONNECT = HANDSHAKE_MODE_QR_BOOTSTRAP,
): Promise<{ channel: SecureChannel; completed: CompletedPhoneHandshake; secureReady: Record<string, unknown> }> {
  const pending = await startPhoneHandshake({
    pairing: fixture.pairing,
    identity: fixture.phoneIdentity,
    phoneDeviceId: PHONE_DEVICE_ID,
    handshakeMode: mode,
    clientNonce: fixture.phoneNonce,
    ephemeral: fixture.phoneEphemeral,
  });
  const hello = await fixture.transport.handleIncoming(JSON.stringify(pending.clientHello));
  expect(hello.replies.length).toBe(1);
  const serverHello = JSON.parse(hello.replies[0]) as ServerHello;
  expect(serverHello.kind).toBe("serverHello");

  const completed = await finishPhoneHandshake(pending, serverHello, fixture.phoneIdentity, FIXED_NOW);
  const auth = await fixture.transport.handleIncoming(JSON.stringify(completed.clientAuth));
  expect(auth.replies.length).toBe(1);
  const secureReady = JSON.parse(auth.replies[0]) as Record<string, unknown>;
  expect(secureReady.kind).toBe("secureReady");
  return { channel: createPhoneChannel(completed), completed, secureReady };
}

async function resume(
  fixture: Fixture,
  channel: SecureChannel,
  completed: CompletedPhoneHandshake,
  lastAppliedBridgeOutboundSeq: number,
): Promise<string[]> {
  const result = await fixture.transport.handleIncoming(JSON.stringify({
    kind: "resumeState",
    sessionId: SESSION_ID,
    keyEpoch: completed.keyEpoch,
    lastAppliedBridgeOutboundSeq,
    bridgeReplayEpoch: completed.bridgeReplayEpoch,
  }));
  return result.replies;
}

test("qr bootstrap handshake produces matching transcript and secureReady", async () => {
  const fixture = await createFixture();
  const pending = await startPhoneHandshake({
    pairing: fixture.pairing,
    identity: fixture.phoneIdentity,
    phoneDeviceId: PHONE_DEVICE_ID,
    clientNonce: fixture.phoneNonce,
    ephemeral: fixture.phoneEphemeral,
  });
  const hello = await fixture.transport.handleIncoming(JSON.stringify(pending.clientHello));
  const serverHello = JSON.parse(hello.replies[0]) as ServerHello;

  expect(serverHello.protocolVersion).toBe(SECURE_PROTOCOL_VERSION);
  expect(serverHello.sessionId).toBe(SESSION_ID);
  expect(serverHello.macDeviceId).toBe(MAC_DEVICE_ID);
  expect(serverHello.displayName).toBe("Studio Mac");
  expect(serverHello.clientNonce).toBe(toBase64(fixture.phoneNonce));
  expect(serverHello.bridgeReplayEpoch.length).toBe(32);
  expect(serverHello.keyEpoch).toBe(1);

  const completed = await finishPhoneHandshake(pending, serverHello, fixture.phoneIdentity, FIXED_NOW);
  expect(completed.keyEpoch).toBe(1);
  expect(completed.keys.phoneToMacKey.length).toBe(32);
  expect(completed.keys.macToPhoneKey.length).toBe(32);
  expect(toBase64(completed.keys.phoneToMacKey)).not.toBe(toBase64(completed.keys.macToPhoneKey));

  const auth = await fixture.transport.handleIncoming(JSON.stringify(completed.clientAuth));
  const secureReady = JSON.parse(auth.replies[0]) as Record<string, unknown>;
  expect(secureReady).toEqual({
    kind: "secureReady",
    sessionId: SESSION_ID,
    keyEpoch: 1,
    macDeviceId: MAC_DEVICE_ID,
  });
  expect(fixture.transport.trustedPhoneKeys()[PHONE_DEVICE_ID]).toBe(fixture.phoneIdentity.publicKeyB64);
  expect(fixture.transport.debugState().phoneDeviceId).toBe(PHONE_DEVICE_ID);
});

test("phone and bridge exchange encrypted envelopes in both directions", async () => {
  const fixture = await createFixture();
  const { channel, completed } = await completeHandshake(fixture);
  await resume(fixture, channel, completed, 0);

  const outbound = await fixture.transport.queueOutbound(JSON.stringify({ id: 1, result: { threads: [] } }));
  expect(outbound).not.toBe(null);
  const decrypted = await channel.decryptEnvelope(JSON.parse(outbound as string) as EncryptedEnvelope);
  expect(JSON.parse(decrypted.payloadText)).toEqual({ id: 1, result: { threads: [] } });
  expect(decrypted.bridgeOutboundSeq).toBe(1);

  const envelope = await channel.encryptText(JSON.stringify({ id: 2, method: "thread/list", params: {} }));
  const inbound = await fixture.transport.handleIncoming(JSON.stringify(envelope));
  expect(inbound.handled).toBe(true);
  expect(inbound.replies.length).toBe(0);
  expect(inbound.applicationMessages.length).toBe(1);
  expect(JSON.parse(inbound.applicationMessages[0].text)).toEqual({ id: 2, method: "thread/list", params: {} });
});

test("envelopes reject replays and tampered ciphertext", async () => {
  const fixture = await createFixture();
  const { channel, completed } = await completeHandshake(fixture);
  await resume(fixture, channel, completed, 0);

  const first = await channel.encryptText("hello");
  const handledFirst = await fixture.transport.handleIncoming(JSON.stringify(first));
  expect(handledFirst.applicationMessages[0].text).toBe("hello");

  const replayed = await fixture.transport.handleIncoming(JSON.stringify(first));
  expect(replayed.replies.length).toBe(1);
  expect(JSON.parse(replayed.replies[0]).code).toBe("invalid_envelope");

  const tampered = await channel.encryptText("hello");
  tampered.ciphertext = toBase64(utf8("nope"));
  const tamperedResult = await fixture.transport.handleIncoming(JSON.stringify(tampered));
  expect(JSON.parse(tamperedResult.replies[0]).code).toBe("decrypt_failed");
});

test("trusted reconnect requires a remembered phone identity", async () => {
  const fixture = await createFixture();
  const stranger = await generateIdentityKeyPair();
  const strangerIdentity = await importIdentity(stranger.stored, PHONE_DEVICE_ID);
  const pending = await startPhoneHandshake({
    pairing: fixture.pairing,
    identity: strangerIdentity,
    phoneDeviceId: PHONE_DEVICE_ID,
    handshakeMode: HANDSHAKE_MODE_TRUSTED_RECONNECT,
    clientNonce: fixture.phoneNonce,
    ephemeral: fixture.phoneEphemeral,
  });
  const result = await fixture.transport.handleIncoming(JSON.stringify(pending.clientHello));
  expect(JSON.parse(result.replies[0]).code).toBe("phone_not_trusted");
});

test("reconnect after a paired bootstrap succeeds and bumps the key epoch", async () => {
  const fixture = await createFixture();
  const first = await completeHandshake(fixture);
  await resume(fixture, first.channel, first.completed, 0);
  await fixture.transport.queueOutbound(JSON.stringify({ id: 10, result: "ok" }));

  const secondEphemeral = await generateEphemeralKeyPair();
  const second = await completeHandshakeWith(fixture, HANDSHAKE_MODE_TRUSTED_RECONNECT, secondEphemeral, new Uint8Array(32).fill(9));
  expect(second.completed.keyEpoch).toBe(2);
  expect(second.channel.keyEpoch).toBe(2);
  await resume(fixture, second.channel, second.completed, 0);
  const reply = await fixture.transport.queueOutbound(JSON.stringify({ id: 11, result: "ok" }));
  const decrypted = await second.channel.decryptEnvelope(JSON.parse(reply as string) as EncryptedEnvelope);
  expect(JSON.parse(decrypted.payloadText)).toEqual({ id: 11, result: "ok" });
});

async function completeHandshakeWith(
  fixture: Fixture,
  mode: typeof HANDSHAKE_MODE_QR_BOOTSTRAP | typeof HANDSHAKE_MODE_TRUSTED_RECONNECT,
  ephemeral: EphemeralKeyPair,
  nonce: Uint8Array,
) {
  const pending = await startPhoneHandshake({
    pairing: fixture.pairing,
    identity: fixture.phoneIdentity,
    phoneDeviceId: PHONE_DEVICE_ID,
    handshakeMode: mode,
    clientNonce: nonce,
    ephemeral,
  });
  const hello = await fixture.transport.handleIncoming(JSON.stringify(pending.clientHello));
  const serverHello = JSON.parse(hello.replies[0]) as ServerHello;
  const completed = await finishPhoneHandshake(pending, serverHello, fixture.phoneIdentity, FIXED_NOW);
  await fixture.transport.handleIncoming(JSON.stringify(completed.clientAuth));
  return { channel: createPhoneChannel(completed), completed };
}

test("resume replays buffered messages after the phone's cursor", async () => {
  const fixture = await createFixture();
  const pending = await startPhoneHandshake({
    pairing: fixture.pairing,
    identity: fixture.phoneIdentity,
    phoneDeviceId: PHONE_DEVICE_ID,
    clientNonce: fixture.phoneNonce,
    ephemeral: fixture.phoneEphemeral,
  });
  const hello = await fixture.transport.handleIncoming(JSON.stringify(pending.clientHello));
  const serverHello = JSON.parse(hello.replies[0]) as ServerHello;
  const completed = await finishPhoneHandshake(pending, serverHello, fixture.phoneIdentity, FIXED_NOW);
  await fixture.transport.handleIncoming(JSON.stringify(completed.clientAuth));

  expect(await fixture.transport.queueOutbound(JSON.stringify({ method: "one" }))).toBe(null);
  expect(await fixture.transport.queueOutbound(JSON.stringify({ method: "two" }))).toBe(null);
  expect(await fixture.transport.queueOutbound(JSON.stringify({ method: "three" }))).toBe(null);

  const channel = createPhoneChannel(completed);
  const replies = await resume(fixture, channel, completed, 0);
  expect(replies.length).toBe(3);
  const texts: string[] = [];
  for (const reply of replies) {
    const payload = await channel.decryptEnvelope(JSON.parse(reply) as EncryptedEnvelope);
    texts.push(JSON.parse(payload.payloadText));
  }
  expect(texts).toEqual([{ method: "one" }, { method: "two" }, { method: "three" }]);
});

test("resume with a stale replay epoch resets the bridge sequence", async () => {
  const fixture = await createFixture();
  const { channel, completed } = await completeHandshake(fixture);
  await resume(fixture, channel, completed, 0);
  await fixture.transport.queueOutbound("only");

  const result = await fixture.transport.handleIncoming(JSON.stringify({
    kind: "resumeState",
    sessionId: SESSION_ID,
    keyEpoch: completed.keyEpoch,
    lastAppliedBridgeOutboundSeq: 99,
    bridgeReplayEpoch: "00000000000000000000000000000000",
  }));
  const payload = await channel.decryptEnvelope(JSON.parse(result.replies[0]) as EncryptedEnvelope);
  const marker = JSON.parse(payload.payloadText);
  expect(marker.method).toBe("remodex/bufferedReplay/reset");
  expect(marker.params.remodexBufferedReplayReset).toBe(true);
  expect(marker.params.bridgeReplayEpoch).toBe(completed.bridgeReplayEpoch);
  expect(marker.params.resetBridgeOutboundSeqTo).toBe(0);
});

test("mismatched protocol version and session are rejected", async () => {
  const fixture = await createFixture();
  const clientHello: ClientHello = {
    kind: "clientHello",
    protocolVersion: 1,
    sessionId: SESSION_ID,
    handshakeMode: HANDSHAKE_MODE_QR_BOOTSTRAP,
    phoneDeviceId: PHONE_DEVICE_ID,
    phoneIdentityPublicKey: fixture.phoneIdentity.publicKeyB64,
    phoneEphemeralPublicKey: fixture.phoneEphemeral.publicKeyB64,
    clientNonce: toBase64(fixture.phoneNonce),
  };
  const stale = await fixture.transport.handleIncoming(JSON.stringify(clientHello));
  expect(JSON.parse(stale.replies[0]).code).toBe("update_required");

  const wrongSession = await fixture.transport.handleIncoming(JSON.stringify({ ...clientHello, protocolVersion: 2, sessionId: "other" }));
  expect(JSON.parse(wrongSession.replies[0]).code).toBe("update_required");
});

test("plain codex notifications without a kind trigger update_required", async () => {
  const fixture = await createFixture();
  const result = await fixture.transport.handleIncoming(JSON.stringify({ id: 3, method: "thread/list", params: {} }));
  expect(result.handled).toBe(true);
  expect(JSON.parse(result.replies[0]).code).toBe("update_required");
  const ignored = await fixture.transport.handleIncoming("not json");
  expect(ignored.handled).toBe(false);
});

test("expired pairing rejects a qr bootstrap hello", async () => {
  const macKeys = await generateIdentityKeyPair();
  const phoneKeys = await generateIdentityKeyPair();
  const macIdentity = await importIdentity(macKeys.stored, MAC_DEVICE_ID);
  const phoneIdentity = await importIdentity(phoneKeys.stored, PHONE_DEVICE_ID);
  let now = FIXED_NOW;
  const transport = new MacSecureTransport({
    sessionId: SESSION_ID,
    macDeviceId: MAC_DEVICE_ID,
    identity: macIdentity,
    now: () => now,
    trustedPhones: new MemoryTrustedPhoneStore(),
  });
  const pairing = transport.createPairingPayload("wss://relay.example.com");
  now += 5 * 60 * 1000;
  const pending = await startPhoneHandshake({
    pairing,
    identity: phoneIdentity,
    phoneDeviceId: PHONE_DEVICE_ID,
  });
  const result = await transport.handleIncoming(JSON.stringify(pending.clientHello));
  expect(JSON.parse(result.replies[0]).code).toBe("pairing_expired");
});

test("transcript bytes cover every handshake field", async () => {
  const fixture = await createFixture();
  const pending = await startPhoneHandshake({
    pairing: fixture.pairing,
    identity: fixture.phoneIdentity,
    phoneDeviceId: PHONE_DEVICE_ID,
    clientNonce: fixture.phoneNonce,
    ephemeral: fixture.phoneEphemeral,
  });
  const hello = await fixture.transport.handleIncoming(JSON.stringify(pending.clientHello));
  const serverHello = JSON.parse(hello.replies[0]) as ServerHello;
  const completed = await finishPhoneHandshake(pending, serverHello, fixture.phoneIdentity, FIXED_NOW);
  const transcript = completed.transcriptBytes;
  const text = fromUtf8(transcript);
  expect(text.includes("remodex-e2ee-v1")).toBe(true);
  expect(text.includes(SESSION_ID)).toBe(true);
  expect(text.includes(MAC_DEVICE_ID)).toBe(true);
  expect(text.includes(PHONE_DEVICE_ID)).toBe(true);
  expect(text.includes("qr_bootstrap")).toBe(true);
});
