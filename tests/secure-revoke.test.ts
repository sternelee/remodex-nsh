import { expect, test } from "nsh/test";
import { toBase64 } from "../src/core/encoding";
import {
  HANDSHAKE_MODE_TRUSTED_RECONNECT,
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
  generateEphemeralKeyPair,
  generateIdentityKeyPair,
  importIdentity,
  type EphemeralKeyPair,
  type IdentityWithKey,
} from "../src/secure/keys";

const SESSION_ID = "session-revoke-1";
const MAC_DEVICE_ID = "mac-revoke-1";
const PHONE_DEVICE_ID = "phone-revoke-1";
const FIXED_NOW = 1_900_000_000_000;

interface Fixture {
  phoneIdentity: IdentityWithKey;
  pairing: PairingPayload;
  transport: MacSecureTransport;
  store: MemoryTrustedPhoneStore;
}

async function createFixture(): Promise<Fixture> {
  const macKeys = await generateIdentityKeyPair();
  const phoneKeys = await generateIdentityKeyPair();
  const store = new MemoryTrustedPhoneStore();
  const transport = new MacSecureTransport({
    sessionId: SESSION_ID,
    macDeviceId: MAC_DEVICE_ID,
    identity: await importIdentity(macKeys.stored, MAC_DEVICE_ID),
    displayName: "Studio Mac",
    now: () => FIXED_NOW,
    trustedPhones: store,
  });
  return {
    phoneIdentity: await importIdentity(phoneKeys.stored, PHONE_DEVICE_ID),
    pairing: transport.createPairingPayload("wss://relay.example.com"),
    transport,
    store,
  };
}

async function handshake(
  fixture: Fixture,
  phoneNonce: Uint8Array,
  phoneEphemeral: EphemeralKeyPair,
  mode?: typeof HANDSHAKE_MODE_TRUSTED_RECONNECT,
): Promise<{ completed: CompletedPhoneHandshake; channel: SecureChannel }> {
  const pending = await startPhoneHandshake({
    pairing: fixture.pairing,
    identity: fixture.phoneIdentity,
    phoneDeviceId: PHONE_DEVICE_ID,
    handshakeMode: mode,
    clientNonce: phoneNonce,
    ephemeral: phoneEphemeral,
  });
  const hello = await fixture.transport.handleIncoming(JSON.stringify(pending.clientHello));
  const serverHello = JSON.parse(hello.replies[0]) as ServerHello;
  const completed = await finishPhoneHandshake(
    pending,
    serverHello,
    fixture.phoneIdentity,
    FIXED_NOW,
  );
  await fixture.transport.handleIncoming(JSON.stringify(completed.clientAuth));
  return { completed, channel: createPhoneChannel(completed) };
}

test("removing a connected phone cuts its channel and tells it why", async () => {
  const fixture = await createFixture();
  const nonce = new Uint8Array(32).fill(3);
  await handshake(fixture, nonce, await generateEphemeralKeyPair());
  expect(fixture.transport.isReady()).toBe(true);
  expect(fixture.transport.trustedPhoneKeys()[PHONE_DEVICE_ID]).toBeTruthy();

  const outcome = fixture.transport.forgetTrustedPhone(PHONE_DEVICE_ID);
  expect(outcome.forgotten).toBe(true);
  expect(outcome.connected).toBe(true);
  expect(outcome.reply).not.toBe(null);
  const reply = JSON.parse(outcome.reply ?? "{}") as Record<string, unknown>;
  expect(reply.kind).toBe("secureError");
  expect(reply.code).toBe("phone_not_trusted");

  // The keys are gone, the channel is closed, and nothing can be queued for it.
  expect(fixture.transport.trustedPhoneKeys()[PHONE_DEVICE_ID]).toBeUndefined();
  expect(fixture.store.all()[PHONE_DEVICE_ID]).toBeUndefined();
  expect(fixture.transport.isReady()).toBe(false);
  expect(fixture.transport.debugState().keyEpoch).toBe(0);
  const frame = await fixture.transport.queueOutbound(JSON.stringify({ id: 1, result: {} }));
  expect(frame).toBe(null);
});

test("removing a phone that was never paired changes nothing", async () => {
  const fixture = await createFixture();
  const outcome = fixture.transport.forgetTrustedPhone("phone-unknown");
  expect(outcome).toEqual({ forgotten: false, connected: false, reply: null });
  expect(fixture.transport.isReady()).toBe(false);
});

test("a revoked phone is refused when it tries a trusted reconnect", async () => {
  const fixture = await createFixture();
  await handshake(fixture, new Uint8Array(32).fill(5), await generateEphemeralKeyPair());
  fixture.transport.forgetTrustedPhone(PHONE_DEVICE_ID);

  const pending = await startPhoneHandshake({
    pairing: fixture.pairing,
    identity: fixture.phoneIdentity,
    phoneDeviceId: PHONE_DEVICE_ID,
    handshakeMode: HANDSHAKE_MODE_TRUSTED_RECONNECT,
    clientNonce: new Uint8Array(32).fill(9),
    ephemeral: await generateEphemeralKeyPair(),
  });
  const hello = await fixture.transport.handleIncoming(JSON.stringify(pending.clientHello));
  const reply = JSON.parse(hello.replies[0]) as Record<string, unknown>;
  expect(reply.kind).toBe("secureError");
  expect(reply.code).toBe("phone_not_trusted");
  expect(fixture.transport.isReady()).toBe(false);
});

test("a revoked phone can pair again by scanning a new code", async () => {
  const fixture = await createFixture();
  await handshake(fixture, new Uint8Array(32).fill(6), await generateEphemeralKeyPair());
  fixture.transport.forgetTrustedPhone(PHONE_DEVICE_ID);
  const nonce = new Uint8Array(32).fill(8);
  const ephemeral = await generateEphemeralKeyPair();
  const pending = await startPhoneHandshake({
    pairing: fixture.pairing,
    identity: fixture.phoneIdentity,
    phoneDeviceId: PHONE_DEVICE_ID,
    clientNonce: nonce,
    ephemeral,
  });
  expect(toBase64(pending.clientNonce)).toBe(toBase64(nonce));
  const hello = await fixture.transport.handleIncoming(JSON.stringify(pending.clientHello));
  const serverHello = JSON.parse(hello.replies[0]) as ServerHello;
  expect(serverHello.kind).toBe("serverHello");
  const completed = await finishPhoneHandshake(pending, serverHello, fixture.phoneIdentity, FIXED_NOW);
  await fixture.transport.handleIncoming(JSON.stringify(completed.clientAuth));
  expect(fixture.transport.isReady()).toBe(true);
  expect(fixture.transport.trustedPhoneKeys()[PHONE_DEVICE_ID]).toBe(
    fixture.phoneIdentity.publicKeyB64,
  );
});
