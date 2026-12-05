#!/usr/bin/env node
// Cross-implementation interop check for the secure transport.
//
// Runs the *original* phodex-bridge secure transport (Node, real crypto) against
// the nsh rewrite's iPhone transport. Any deviation in transcript encoding,
// signatures, HKDF labels, nonces or envelope framing shows up as a failed
// handshake, a failed signature check or an undecryptable payload.
//
// Usage: node tools/interop-harness.mjs [--bridge-src <path>]

import * as nodeCrypto from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";

const webcrypto = nodeCrypto.webcrypto;
// nsh exposes createHash on the global crypto object; Node's global only has
// WebCrypto. Shim it so the same modules run under both runtimes.
Object.defineProperty(globalThis, "crypto", {
  configurable: true,
  value: new Proxy(webcrypto, {
    get(target, property) {
      if (property === "createHash") return nodeCrypto.createHash;
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }),
});

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DEFAULT_BRIDGE_SRC = "/Users/sternelee/Downloads/remodex-main/phodex-bridge/src";
const bridgeSrcArgIndex = process.argv.indexOf("--bridge-src");
const bridgeSrc = bridgeSrcArgIndex > 0 ? path.resolve(process.argv[bridgeSrcArgIndex + 1]) : DEFAULT_BRIDGE_SRC;

const { register } = await import("node:module");
register("./ts-resolve-hook.mjs", import.meta.url);

const require = createRequire(import.meta.url);
const { createBridgeSecureTransport } = require(path.join(bridgeSrc, "secure-transport.js"));

const { startPhoneHandshake, finishPhoneHandshake, createPhoneChannel } = await import(
  path.join(REPO_ROOT, "src/secure/phone.ts")
);
const { generateIdentityKeyPair, importIdentity } = await import(
  path.join(REPO_ROOT, "src/secure/keys.ts")
);
const { MacSecureTransport, MemoryTrustedPhoneStore } = await import(
  path.join(REPO_ROOT, "src/secure/mac.ts")
);

const SESSION_ID = "interop-session-01";
const MAC_DEVICE_ID = "mac-interop";
const PHONE_DEVICE_ID = "phone-interop";

let failures = 0;
function check(label, condition, detail = "") {
  if (condition) {
    console.log(`  ok  ${label}`);
    return;
  }
  failures += 1;
  console.error(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
}

function assertEqual(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(label, a === e, `expected ${e}, got ${a}`);
}

function base64ToBase64Url(value) {
  return value.replace(/\+/g, "-").replace(/\//g, "_");
}

function createNodeIdentity() {
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync("ed25519");
  const publicJwk = publicKey.export({ format: "jwk" });
  const privateJwk = privateKey.export({ format: "jwk" });
  const rawPublic = Buffer.from(publicJwk.x, "base64url");
  return {
    publicKeyB64: rawPublic.toString("base64"),
    privateKeyB64Url: base64ToBase64Url(privateJwk.d),
    publicJwkX: publicJwk.x,
    storedJwk: { kty: "OKP", crv: "Ed25519", x: publicJwk.x, d: privateJwk.d },
  };
}

async function createNshIdentity(deviceId) {
  const { identity, stored } = await generateIdentityKeyPair();
  const imported = await importIdentity(stored, deviceId);
  return { identity: imported, publicKeyB64: identity.publicKeyB64 };
}

async function runBridgeVsNshPhone() {
  console.log("\n[1] original Node bridge <-> nsh iPhone transport");
  const macNodeIdentity = createNodeIdentity();
  const deviceState = {
    macDeviceId: MAC_DEVICE_ID,
    macIdentityPublicKey: macNodeIdentity.publicKeyB64,
    macIdentityPrivateKey: macNodeIdentity.privateKeyB64Url,
    trustedPhones: {},
  };
  const bridge = createBridgeSecureTransport({
    sessionId: SESSION_ID,
    relayUrl: "wss://relay.interop.test",
    deviceState,
    displayName: "Interop Mac",
    persistTrustedPhone: false,
  });

  // Stand-in for the relay socket: the bridge binds its live sender once and
  // then pushes control traffic plus replay frames through it.
  const socket = {
    wires: [],
    send(message) {
      this.wires.push(typeof message === "string" ? message : JSON.stringify(message));
      return true;
    },
    drain() {
      return this.wires.splice(0);
    },
    nextEnvelope(kind) {
      const index = this.wires.findIndex((wire) => {
        try {
          return JSON.parse(wire).kind === kind;
        } catch {
          return false;
        }
      });
      if (index < 0) return null;
      const [wire] = this.wires.splice(index, 1);
      return JSON.parse(wire);
    },
  };
  bridge.bindLiveSendWireMessage((message) => socket.send(message));

  const pairing = bridge.createPairingPayload();
  assertEqual("pairing payload version", pairing.v, 2);
  assertEqual("pairing relay", pairing.relay, "wss://relay.interop.test");

  const phone = await createNshIdentity(PHONE_DEVICE_ID);
  const pending = await startPhoneHandshake({
    pairing: { ...pairing, displayName: pairing.displayName || "" },
    identity: phone.identity,
    phoneDeviceId: PHONE_DEVICE_ID,
  });
  const applicationMessages = [];
  bridge.handleIncomingWireMessage(JSON.stringify(pending.clientHello), {
    sendControlMessage: (message) => socket.send(message),
    onApplicationMessage: (message) => applicationMessages.push(message),
  });
  const serverHello = socket.nextEnvelope("serverHello");
  check("bridge answered clientHello", Boolean(serverHello));
  if (!serverHello) return;
  assertEqual("serverHello session", serverHello.sessionId, SESSION_ID);
  assertEqual("serverHello mac identity", serverHello.macIdentityPublicKey, macNodeIdentity.publicKeyB64);

  let completed;
  try {
    completed = await finishPhoneHandshake(pending, serverHello, phone.identity, Date.now());
    check("nsh phone verified the real bridge signature", true);
  } catch (error) {
    check("nsh phone verified the real bridge signature", false, error.message);
    return;
  }

  bridge.handleIncomingWireMessage(JSON.stringify(completed.clientAuth), {
    sendControlMessage: (message) => socket.send(message),
    onApplicationMessage: (message) => applicationMessages.push(message),
  });
  const secureReady = socket.nextEnvelope("secureReady");
  check("bridge accepted clientAuth", Boolean(secureReady));
  if (!secureReady) return;
  assertEqual("secureReady keyEpoch", secureReady.keyEpoch, completed.keyEpoch);
  assertEqual("bridge replay epoch", completed.bridgeReplayEpoch.length, 32);

  const channel = createPhoneChannel(completed);
  bridge.handleIncomingWireMessage(JSON.stringify({
    kind: "resumeState",
    sessionId: SESSION_ID,
    keyEpoch: completed.keyEpoch,
    lastAppliedBridgeOutboundSeq: 0,
    bridgeReplayEpoch: completed.bridgeReplayEpoch,
  }), { sendControlMessage: (message) => socket.send(message), onApplicationMessage: () => {} });

  bridge.queueOutboundApplicationMessage(
    JSON.stringify({ id: 1, method: "thread/list", params: {} }),
    (message) => socket.send(message),
  );
  bridge.queueOutboundApplicationMessage(
    JSON.stringify({ method: "thread/started", params: { threadId: "t1" } }),
    (message) => socket.send(message),
  );
  const liveWires = socket.drain().filter((wire) => JSON.parse(wire).kind === "encryptedEnvelope");
  check("bridge emitted two live envelopes", liveWires.length === 2, String(liveWires.length));

  const decrypted = [];
  for (const wire of liveWires) {
    try {
      decrypted.push(await channel.decryptEnvelope(JSON.parse(wire)));
    } catch (error) {
      check("nsh phone decrypted a real bridge envelope", false, error.message);
    }
  }
  check("nsh phone decrypted real bridge envelopes", decrypted.length === 2);
  if (decrypted.length === 2) {
    assertEqual("first payload", JSON.parse(decrypted[0].payloadText), { id: 1, method: "thread/list", params: {} });
    assertEqual("first bridge seq", decrypted[0].bridgeOutboundSeq, 1);
    assertEqual("second bridge seq", decrypted[1].bridgeOutboundSeq, 2);
  }

  const phoneEnvelope = await channel.encryptText(JSON.stringify({ id: 2, method: "turn/start", params: { text: "hi" } }));
  bridge.handleIncomingWireMessage(JSON.stringify(phoneEnvelope), {
    sendControlMessage: (message) => socket.send(message),
    onApplicationMessage: (message) => applicationMessages.push(message),
  });
  assertEqual("bridge decrypted the nsh phone envelope", applicationMessages, [
    JSON.stringify({ id: 2, method: "turn/start", params: { text: "hi" } }),
  ]);

  bridge.handleIncomingWireMessage(JSON.stringify(phoneEnvelope), {
    sendControlMessage: (message) => socket.send(message),
    onApplicationMessage: () => {},
  });
  check(
    "bridge rejected a replayed counter",
    Boolean(socket.drain().find((wire) => {
      try {
        return JSON.parse(wire).kind === "secureError" && JSON.parse(wire).code === "invalid_envelope";
      } catch {
        return false;
      }
    })),
  );

  // Trusted reconnect: a fresh secure session with an epoch from another bridge
  // process must trigger reset/replay markers on the live sender.
  const secondPending = await startPhoneHandshake({
    pairing: { ...pairing, displayName: pairing.displayName || "" },
    identity: phone.identity,
    phoneDeviceId: PHONE_DEVICE_ID,
    handshakeMode: "trusted_reconnect",
  });
  bridge.handleIncomingWireMessage(JSON.stringify(secondPending.clientHello), {
    sendControlMessage: (message) => socket.send(message),
    onApplicationMessage: () => {},
  });
  const secondServerHello = socket.nextEnvelope("serverHello");
  check("trusted reconnect got serverHello", Boolean(secondServerHello));
  if (!secondServerHello) return;
  const secondCompleted = await finishPhoneHandshake(secondPending, secondServerHello, phone.identity, Date.now());
  bridge.handleIncomingWireMessage(JSON.stringify(secondCompleted.clientAuth), {
    sendControlMessage: (message) => socket.send(message),
    onApplicationMessage: () => {},
  });
  const secondReady = socket.nextEnvelope("secureReady");
  assertEqual("trusted reconnect secureReady", secondReady.kind, "secureReady");
  check("trusted reconnect bumped keyEpoch", secondCompleted.keyEpoch > completed.keyEpoch);

  const secondChannel = createPhoneChannel(secondCompleted);
  bridge.handleIncomingWireMessage(JSON.stringify({
    kind: "resumeState",
    sessionId: SESSION_ID,
    keyEpoch: secondCompleted.keyEpoch,
    lastAppliedBridgeOutboundSeq: 0,
    bridgeReplayEpoch: "00000000000000000000000000000000",
  }), { sendControlMessage: (message) => socket.send(message), onApplicationMessage: () => {} });

  const resetPayloads = [];
  for (const wire of socket.drain()) {
    const parsed = JSON.parse(wire);
    if (parsed.kind !== "encryptedEnvelope") continue;
    const payload = await secondChannel.decryptEnvelope(parsed);
    resetPayloads.push(JSON.parse(payload.payloadText));
  }
  check("reconnect produced replay traffic", resetPayloads.length > 0, String(resetPayloads.length));
  check(
    "replay announced a sequence reset",
    resetPayloads.some((entry) => entry.method === "remodex/bufferedReplay/reset"),
    JSON.stringify(resetPayloads.map((entry) => entry.method || "?")),
  );

  // A reconnect that presents the current epoch and an honest cursor must get
  // the stored backlog back, tagged as catch-up content.
  const thirdPending = await startPhoneHandshake({
    pairing: { ...pairing, displayName: pairing.displayName || "" },
    identity: phone.identity,
    phoneDeviceId: PHONE_DEVICE_ID,
    handshakeMode: "trusted_reconnect",
  });
  bridge.handleIncomingWireMessage(JSON.stringify(thirdPending.clientHello), {
    sendControlMessage: (message) => socket.send(message),
    onApplicationMessage: () => {},
  });
  const thirdServerHello = socket.nextEnvelope("serverHello");
  check("third reconnect got serverHello", Boolean(thirdServerHello));
  if (!thirdServerHello) return;
  const thirdCompleted = await finishPhoneHandshake(thirdPending, thirdServerHello, phone.identity, Date.now());
  bridge.handleIncomingWireMessage(JSON.stringify(thirdCompleted.clientAuth), {
    sendControlMessage: (message) => socket.send(message),
    onApplicationMessage: () => {},
  });
  socket.nextEnvelope("secureReady");
  const thirdChannel = createPhoneChannel(thirdCompleted);
  bridge.handleIncomingWireMessage(JSON.stringify({
    kind: "resumeState",
    sessionId: SESSION_ID,
    keyEpoch: thirdCompleted.keyEpoch,
    lastAppliedBridgeOutboundSeq: 0,
    bridgeReplayEpoch: thirdCompleted.bridgeReplayEpoch,
  }), { sendControlMessage: (message) => socket.send(message), onApplicationMessage: () => {} });

  const replayedPayloads = [];
  for (const wire of socket.drain()) {
    const parsed = JSON.parse(wire);
    if (parsed.kind !== "encryptedEnvelope") continue;
    const payload = await thirdChannel.decryptEnvelope(parsed);
    replayedPayloads.push(JSON.parse(payload.payloadText));
  }
  check(
    "replay delivered stored application messages",
    replayedPayloads.some((entry) => entry.method === "thread/list"),
    JSON.stringify(replayedPayloads.map((entry) => entry.method || "replayed")),
  );
  check(
    "replay tagged historical notifications",
    replayedPayloads.some((entry) => entry.params?.remodexReplayedEvent === true),
    JSON.stringify(replayedPayloads),
  );
  check(
    "replay completed marker sent",
    replayedPayloads.some((entry) => entry.method === "remodex/bufferedReplay/completed"),
    JSON.stringify(replayedPayloads.map((entry) => entry.method || "?")),
  );
}

async function runNshMacVsNshPhone() {
  console.log("\n[2] nsh MacSecureTransport <-> nsh phone (replay + gap semantics)");
  const macKeys = await createNshIdentity(MAC_DEVICE_ID);
  const phone = await createNshIdentity(PHONE_DEVICE_ID);
  const transport = new MacSecureTransport({
    sessionId: SESSION_ID,
    macDeviceId: MAC_DEVICE_ID,
    identity: macKeys.identity,
    displayName: "nsh bridge",
    relayUrl: "wss://relay.interop.test",
    trustedPhones: new MemoryTrustedPhoneStore(),
  });
  const pairing = transport.createPairingPayload();
  const pending = await startPhoneHandshake({
    pairing: { ...pairing },
    identity: phone.identity,
    phoneDeviceId: PHONE_DEVICE_ID,
  });
  const hello = await transport.handleIncoming(JSON.stringify(pending.clientHello));
  const completed = await finishPhoneHandshake(
    pending,
    JSON.parse(hello.replies[0]),
    phone.identity,
    Date.now(),
  );
  await transport.handleIncoming(JSON.stringify(completed.clientAuth));
  const channel = createPhoneChannel(completed);
  await transport.handleIncoming(JSON.stringify({
    kind: "resumeState",
    sessionId: SESSION_ID,
    keyEpoch: completed.keyEpoch,
    lastAppliedBridgeOutboundSeq: 0,
    bridgeReplayEpoch: completed.bridgeReplayEpoch,
  }));
  const live = await transport.queueOutbound(JSON.stringify({ method: "turn/started" }));
  const livePayload = await channel.decryptEnvelope(JSON.parse(live));
  check("nsh mac live envelope decrypts", livePayload.payloadText.includes("turn/started"));

  const markerState = transport.debugState();
  assertEqual("nsh mac is resumed", markerState.ready, true);
  assertEqual("nsh mac phone", markerState.phoneDeviceId, PHONE_DEVICE_ID);
}

async function main() {
  await runBridgeVsNshPhone();
  await runNshMacVsNshPhone();
  console.log("");
  if (failures > 0) {
    console.error(`interop harness failed: ${failures} check(s)`);
    process.exit(1);
  }
  console.log("interop harness passed");
}

await main();
