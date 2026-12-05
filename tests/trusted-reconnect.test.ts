// A phone trusted by one bridge process must survive a bridge restart: the trust callback
// persists the device key, and the next process accepts the signed trusted reconnect.

import { expect, test } from "nsh/test";
import { createBridgeSession } from "../src/bridge/session";
import { createPhoneSession } from "../src/client/phone-session";
import { createMemoryRelay } from "../src/client/memory-relay";
import { generateDeviceIdentity } from "../src/secure/keys";
import { MemoryTrustedPhoneStore } from "../src/secure/mac";
import { parsePairingPayload } from "../src/secure/protocol";
import type { HttpPost } from "../src/relay/trusted-session";

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for the bridge");
}

test("a trusted phone reconnects after the bridge process restarts", async () => {
  const relay = createMemoryRelay();
  const bridgeIdentity = await generateDeviceIdentity();
  const sessionId = "session_restart";

  const saved: Record<string, string> = {};
  const codexSent: Array<{ method?: string; id?: string | number }> = [];
  const codex = {
    sent: codexSent,
    io: {
      send: (raw: string) => {
        codexSent.push(JSON.parse(raw) as { method?: string });
      },
      onMessage: () => {},
    },
  };

  const first = createBridgeSession({
    sessionId,
    relayUrl: "wss://relay.example",
    displayName: "Studio Mac",
    identity: bridgeIdentity.identity,
    codex: { send: codex.io.send, onMessage: codex.io.onMessage },
    connector: relay.connector,
    trustedPhones: new MemoryTrustedPhoneStore(),
    account: { readStatus: async () => null },
    onTrustedPhoneSaved: (phoneDeviceId, publicKey) => {
      saved[phoneDeviceId] = publicKey;
    },
  });
  first.start();

  const phoneIdentity = await generateDeviceIdentity("dev_phone_restart");
  const pairing = parsePairingPayload(first.pairingPayloadText());
  if (!pairing) throw new Error("the bridge produced no pairing payload");

  const phone = createPhoneSession({
    pairing,
    identity: phoneIdentity.identity,
    phoneDeviceId: phoneIdentity.identity.deviceId,
    connector: relay.connector,
    reconnect: false,
  });
  phone.start();
  await waitFor(() => phone.state() === "encrypted");
  expect(Object.keys(saved)).toEqual([phoneIdentity.identity.deviceId]);
  expect(saved[phoneIdentity.identity.deviceId]).toBe(phoneIdentity.identity.publicKeyB64);
  phone.stop();
  first.stop();

  // A new process: only the persisted trust record and the same Mac identity survive.
  const restarted = createBridgeSession({
    sessionId,
    relayUrl: "wss://relay.example",
    displayName: "Studio Mac",
    identity: bridgeIdentity.identity,
    codex: { send: codex.io.send, onMessage: codex.io.onMessage },
    connector: relay.connector,
    trustedPhones: new MemoryTrustedPhoneStore(saved),
    account: { readStatus: async () => null },
    onTrustedPhoneSaved: () => {},
  });
  restarted.start();

  const post: HttpPost = async () => ({
    status: 200,
    body: {
      ok: true,
      macDeviceId: bridgeIdentity.identity.deviceId,
      macIdentityPublicKey: bridgeIdentity.identity.publicKeyB64,
      displayName: "Studio Mac",
      sessionId,
    },
  });
  const reconnected = createPhoneSession({
    trusted: {
      macDeviceId: bridgeIdentity.identity.deviceId,
      relayUrl: "https://relay.example",
      post,
    },
    identity: phoneIdentity.identity,
    phoneDeviceId: phoneIdentity.identity.deviceId,
    connector: relay.connector,
    reconnect: false,
  });
  reconnected.start();
  await waitFor(() => reconnected.state() === "encrypted");
  expect(reconnected.state()).toBe("encrypted");
  expect(restarted.status().connectionStatus).not.toBe("error");
  reconnected.stop();
  restarted.stop();
});
