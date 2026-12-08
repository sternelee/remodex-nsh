// End-to-end coverage for the phone role: real E2EE handshake against
// `createBridgeSession`, a fake Codex app-server, and the in-process relay.

import { expect, test } from "nsh/test";
import { createBridgeSession } from "../src/bridge/session";
import { createMemoryRelay } from "../src/client/memory-relay";
import { createPhoneSession } from "../src/client/phone-session";
import type { JsonValue } from "../src/core/json";
import type { RpcEnvelope } from "../src/codex/rpc";
import { parsePairingPayload, type PairingPayload } from "../src/secure/protocol";
import { generateDeviceIdentity } from "../src/secure/keys";

interface FakeCodex {
  io: {
    send: (text: string) => void;
    onMessage: (handler: (raw: string) => void) => void;
  };
  sent: string[];
  deliver: (value: unknown) => void;
  lastRequest: () => { id: string; method: string; params?: JsonValue };
}

function fakeCodex(): FakeCodex {
  const sent: string[] = [];
  let handler: ((raw: string) => void) | null = null;
  return {
    io: {
      send: (text: string) => {
        sent.push(text);
      },
      onMessage: (next: (raw: string) => void) => {
        handler = next;
      },
    },
    sent,
    deliver: (value: unknown) => {
      if (handler) handler(JSON.stringify(value));
    },
    lastRequest: () => {
      const parsed = JSON.parse(sent[sent.length - 1]) as { id: string; method: string; params?: JsonValue };
      return parsed;
    },
  };
}

async function offlinePairing(): Promise<{ payload: PairingPayload; relay: ReturnType<typeof createMemoryRelay> }> {
  const relay = createMemoryRelay();
  const mac = await generateDeviceIdentity("dev_mac_offline");
  const payload: PairingPayload = {
    v: 2,
    relay: "wss://relay.test",
    sessionId: "session_offline",
    macDeviceId: mac.identity.deviceId,
    macIdentityPublicKey: mac.identity.publicKeyB64,
    expiresAt: Date.now() + 60_000,
    displayName: "Offline Mac",
  };
  return { payload, relay };
}

/** Polls until `check` returns true; nsh timers are coarse, so allow real time. */
async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface PairedRig {
  relay: ReturnType<typeof createMemoryRelay>;
  bridge: ReturnType<typeof createBridgeSession>;
  phone: ReturnType<typeof createPhoneSession>;
  codex: FakeCodex;
  notifications: RpcEnvelope[];
  macIdentityPublicKey: string;
}

async function pair(): Promise<PairedRig> {
  const relay = createMemoryRelay();
  const mac = await generateDeviceIdentity("dev_mac_test");
  const phoneIdentity = await generateDeviceIdentity("dev_phone_test");
  const codex = fakeCodex();
  const bridge = createBridgeSession({
    sessionId: "session_test",
    relayUrl: "wss://relay.test",
    displayName: "Studio Mac",
    identity: mac.identity,
    connector: relay.connector,
    codex: codex.io,
    account: { readStatus: async () => ({ status: "not_logged_in" }) },
  });
  bridge.start();

  const pairing = parsePairingPayload(bridge.pairingPayloadText());
  if (!pairing) throw new Error("bridge produced no pairing payload");
  const phone = createPhoneSession({
    pairing,
    identity: phoneIdentity.identity,
    phoneDeviceId: phoneIdentity.identity.deviceId,
    connector: relay.connector,
    reconnect: false,
  });
  const notifications: RpcEnvelope[] = [];
  phone.onNotification((envelope) => notifications.push(envelope));
  phone.start();
  await phone.ready();
  await bridge.settle();
  return { relay, bridge, phone, codex, notifications, macIdentityPublicKey: mac.identity.publicKeyB64 };
}

test("phone completes the QR handshake and reaches the encrypted state", async () => {
  const rig = await pair();
  expect(rig.phone.state()).toBe("encrypted");
  expect(rig.bridge.isEncrypted()).toBe(true);
  expect(rig.phone.macIdentityPublicKey()).toBe(rig.macIdentityPublicKey);
  expect(rig.phone.displayName()).toBe("Studio Mac");
  expect(rig.phone.sessionId()).toBe("session_test");
  expect(rig.bridge.secure.debugState().phoneDeviceId).toBe("dev_phone_test");
  rig.bridge.stop();
  rig.phone.stop();
});

test("resumeNow reconnects a phone whose socket died in the background", async () => {
  const rig = await pair();
  expect(rig.phone.state()).toBe("encrypted");
  // The socket goes away without the app noticing: this is what a suspend looks
  // like, and why the phone cannot wait for the backoff timer to save it.
  rig.relay.closePhone(1006, "gone");
  await Promise.resolve();
  expect(await rig.phone.resumeNow()).toBe(true);
  expect(rig.phone.state()).toBe("encrypted");
  expect(rig.relay.phoneOnline()).toBe(true);
  // A live session is left alone, so a resume storm sends nothing.
  const framesBefore = rig.relay.toPhone.length;
  expect(await rig.phone.resumeNow()).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(rig.relay.toPhone.length).toBe(framesBefore);
  rig.bridge.stop();
  rig.phone.stop();
});

test("initialize is forwarded by a cold bridge and remembered once warm", async () => {
  const rig = await pair();
  const first = rig.phone.initialize();
  await waitFor(() => rig.codex.sent.length > 0);
  await rig.bridge.settle();
  expect(rig.codex.sent.length).toBe(1);
  const forwarded = rig.codex.lastRequest();
  expect(forwarded.method).toBe("initialize");
  rig.codex.deliver({ jsonrpc: "2.0", id: forwarded.id, result: { userAgent: "codex/1.0" } });
  const result = (await first) as Record<string, JsonValue>;
  expect(result.remodexRuntimeSettingsVersion).toBe(2);
  await rig.bridge.settle();
  // The phone's own `initialized` notification is swallowed by the warm bridge.
  expect(rig.codex.sent.length).toBe(1);

  const second = (await rig.phone.initialize()) as Record<string, JsonValue>;
  expect(second.bridgeManaged).toBe(true);
  expect(second.remodexRuntimeSettingsVersion).toBe(2);
  expect(rig.codex.sent.length).toBe(1);
  rig.bridge.stop();
  rig.phone.stop();
});

test("thread/list round-trips through the encrypted channel", async () => {
  const rig = await pair();
  const pending = rig.phone.listThreads({ limit: 20 });
  await waitFor(() => rig.codex.sent.length > 0);
  await rig.bridge.settle();
  const forwarded = rig.codex.lastRequest();
  expect(forwarded.method).toBe("thread/list");
  expect(rig.codex.sent.length).toBe(1);
  rig.codex.deliver({
    jsonrpc: "2.0",
    id: forwarded.id,
    result: { data: [{ id: "thread_1", title: "First task" }] },
  });
  const result = (await pending) as { data: Array<{ id: string }> };
  expect(result.data.length).toBe(1);
  expect(result.data[0].id).toBe("thread_1");
  rig.bridge.stop();
  rig.phone.stop();
});

test("bridge notifications reach the phone decrypted", async () => {
  const rig = await pair();
  rig.codex.deliver({
    jsonrpc: "2.0",
    method: "thread/started",
    params: { thread: { id: "thread_9" } },
  });
  await waitFor(() => rig.notifications.length > 0);
  await rig.bridge.settle();
  expect(rig.notifications.length).toBe(1);
  expect(rig.notifications[0].method).toBe("thread/started");
  const params = rig.notifications[0].params as { thread: { id: string } };
  expect(params.thread.id).toBe("thread_9");
  rig.bridge.stop();
  rig.phone.stop();
});

test("a phone that connects before the Mac is online reports the Mac as offline", async () => {
  const { payload, relay } = await offlinePairing();
  const phoneIdentity = await generateDeviceIdentity("dev_phone_offline");
  const phone = createPhoneSession({
    pairing: payload,
    identity: phoneIdentity.identity,
    phoneDeviceId: phoneIdentity.identity.deviceId,
    connector: relay.connector,
    reconnect: false,
  });
  phone.onStateChange(() => {});
  phone.start();
  await phone.ready();
  expect(phone.state()).toBe("unpaired");
  expect(phone.lastError()).toBe("The Mac is offline right now.");
  expect(relay.macOnline()).toBe(false);
  phone.stop();
});
