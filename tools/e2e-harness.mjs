#!/usr/bin/env node
// Real end-to-end check for the Rust + nsh rewrite.
//
//   Rust relay server  <->  nsh bridge session  <->  real `codex app-server`
//                         ^
//                         |  real WebSocket (no fakes)
//                         v
//                    nsh phone session (E2EE)
//
// Everything below runs over real sockets and a real child process: the relay is
// the Rust binary in relay-server/, Codex is the real CLI app-server, and the two
// endpoints are the nsh modules from src/. Any protocol drift between the Rust
// relay, the TypeScript bridge, and the phone transport fails this script.
//
// Usage: node --experimental-strip-types tools/e2e-harness.mjs [--skip-codex]

import * as nodeCrypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import process from "node:process";

const webcrypto = nodeCrypto.webcrypto;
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
const RELAY_MANIFEST = path.join(REPO_ROOT, "relay-server/Cargo.toml");
const skipCodex = process.argv.includes("--skip-codex");

const { register } = await import("node:module");
register("./ts-resolve-hook.mjs", import.meta.url);

const { createBridgeSession } = await import(path.join(REPO_ROOT, "src/bridge/session.ts"));
const { createPhoneSession } = await import(path.join(REPO_ROOT, "src/client/phone-session.ts"));
const { generateDeviceIdentity } = await import(path.join(REPO_ROOT, "src/secure/keys.ts"));
const { parsePairingPayload } = await import(path.join(REPO_ROOT, "src/secure/protocol.ts"));
const { MemoryTrustedPhoneStore } = await import(path.join(REPO_ROOT, "src/secure/mac.ts"));
const { createTerminalHandler, createTerminalOperations } = await import(
  path.join(REPO_ROOT, "src/bridge/terminal.ts")
);

let failures = 0;
function check(label, condition, detail = "") {
  if (condition) {
    console.log(`  ok  ${label}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL ${label}${detail ? ` :: ${detail}` : ""}`);
}

const sleep = (millis) => new Promise((resolve) => setTimeout(resolve, millis));

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function relayBinary() {
  const metadata = JSON.parse(
    execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps", "--manifest-path", RELAY_MANIFEST], {
      encoding: "utf8",
    }),
  );
  return path.join(metadata.target_directory, "debug", "remodex-relay");
}

async function startRelay() {
  execFileSync("cargo", ["build", "--manifest-path", RELAY_MANIFEST], { stdio: ["ignore", "pipe", "inherit"] });
  const child = spawn(relayBinary(), [], {
    env: { ...process.env, REMODEX_RELAY_BIND: "127.0.0.1:0", REMODEX_RELAY_GRACE_MS: "1500" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let buffer = "";
  const address = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("relay did not report an address")), 15000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const match = buffer.match(/listening on http:\/\/([\d.]+:\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`relay exited early with code ${code}`));
    });
  });
  return { child, address };
}

/**
 * Node's built-in WebSocket cannot send custom headers, so relay headers are
 * replayed as a `relayMacRegistration` control message on open (the relay support
 * this path for the same reason). The role still travels in the query string.
 */
function nodeConnector(log) {
  return async (url, headers) => {
    const socket = new WebSocket(url);
    const queue = [];
    let waiter = null;
    let closed = false;
    let closeCode = 0;
    let closeReason = "";
    const registration = (() => {
      const read = (name) => headers[name];
      if (!read("x-mac-device-id")) return null;
      return {
        kind: "relayMacRegistration",
        registration: {
          macDeviceId: read("x-mac-device-id"),
          macIdentityPublicKey: read("x-mac-identity-public-key"),
          displayName: read("x-machine-name"),
          trustedPhoneDeviceId: read("x-trusted-phone-device-id"),
          trustedPhonePublicKey: read("x-trusted-phone-public-key"),
          pairingCode: read("x-pairing-code"),
          pairingVersion: Number(read("x-pairing-version") ?? 0) || undefined,
          pairingExpiresAt: Number(read("x-pairing-expires-at") ?? 0) || undefined,
        },
      };
    })();

    socket.addEventListener("message", (event) => {
      const text = typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
      log.push(text);
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve(text);
      } else {
        queue.push(text);
      }
    });
    socket.addEventListener("close", (event) => {
      closed = true;
      closeCode = event.code;
      closeReason = event.reason ?? "";
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve(null);
      }
    });
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error(`websocket failed: ${url}`)), { once: true });
    });
    if (registration) socket.send(JSON.stringify(registration));

    return {
      write: async (data) => {
        socket.send(data);
      },
      read: async () => {
        if (queue.length > 0) return queue.shift();
        if (closed) return null;
        return await new Promise((resolve) => {
          waiter = resolve;
        });
      },
      close: async (code, reason) => {
        socket.close(code ?? 1000, reason ?? "");
      },
      get closeCode() {
        return closeCode;
      },
      get closeReason() {
        return closeReason;
      },
    };
  };
}

async function startCodex() {
  const child = spawn("codex", ["app-server", "-c", "thread_unload_delay_secs=1"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
  });
  const handlers = [];
  child.stdout.on("data", (chunk) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      for (const handler of handlers) handler(trimmed);
    }
  });
  child.stderr.on("data", (chunk) => {
    const text = chunk.toString("utf8").trim();
    if (text) process.stderr.write(`[codex] ${text}\n`);
  });
  await sleep(300);
  return {
    child,
    io: {
      send: (text) => child.stdin.write(`${text}\n`),
      onMessage: (handler) => handlers.push(handler),
    },
  };
}

const wire = { mac: [], phone: [], phone2: [] };
let relay;
let codex;
const sessions = [];

const post = async (url, payload) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
};

try {
  console.log("relay: building and launching the Rust server");
  relay = await startRelay();
  const httpBase = `http://${relay.address}`;
  const wsBase = `ws://${relay.address}`;
  const health = await (await fetch(`${httpBase}/health`)).json();
  check("rust relay answers /health", health.ok === true, JSON.stringify(health));

  const macIdentity = await generateDeviceIdentity("mac_e2e");
  const phoneIdentity = await generateDeviceIdentity("phone_e2e");
  const sessionId = "e2e-session-01";

  codex = skipCodex ? null : await startCodex();
  check(
    "real codex app-server started",
    skipCodex || codex.child.pid !== undefined,
    skipCodex ? "skipped" : "no pid",
  );

  // The phone's Tools screen calls bridge-owned subsystems over the same E2EE channel.
  // A real shell proves the local-handler path travels the Rust relay, not a shortcut.
  let bridgeRef = null;
  const terminal = createTerminalOperations({
    spawn: (command, args, options) => {
      const child = spawn(command, args, options);
      return {
        write: (text) => child.stdin.write(text),
        kill: () => child.kill(),
        onStdout: (handler) => child.stdout.on("data", (bytes) => handler(String(bytes))),
        onStderr: (handler) => child.stderr.on("data", (bytes) => handler(String(bytes))),
        onExit: (handler) => child.on("exit", (code, signal) => handler({ code, signal })),
      };
    },
    command: "/bin/sh",
    args: ["-i"],
    onOutput: (chunk) => bridgeRef?.notifyPhone("remodex/terminal/output", { data: chunk }),
  });

  const bridge = createBridgeSession({
    sessionId,
    relayUrl: wsBase,
    displayName: "Studio Mac",
    extraHandlers: [createTerminalHandler(terminal)],
    identity: macIdentity.identity,
    trustedPhones: new MemoryTrustedPhoneStore({
      [phoneIdentity.identity.deviceId]: phoneIdentity.identity.publicKeyB64,
    }),
    codex: codex
      ? codex.io
      : { send: () => {}, onMessage: () => {} },
    connector: connectorFor("mac"),
    account: { readStatus: async () => null },
  });
  sessions.push(bridge);
  bridgeRef = bridge;
  bridge.start();
  await waitFor(() => bridge.status().connectionStatus === "connected", 5000, "bridge relay connection");
  check("bridge connected to the rust relay", bridge.status().connectionStatus === "connected");

  const phone = createPhoneSession({
    pairing: parsePairingPayload(bridge.pairingPayloadText()),
    identity: phoneIdentity.identity,
    phoneDeviceId: phoneIdentity.identity.deviceId,
    connector: connectorFor("phone"),
  });
  sessions.push(phone);
  phone.start();
  try {
    await waitFor(() => phone.state() === "encrypted", 15000, "phone handshake");
  } catch (error) {
    console.log("phone state:", phone.state(), "lastError:", phone.lastError());
    console.log("phone->relay frames:", wire.phone.map((f) => f.slice(0, 120)));
    console.log("mac->relay frames:", wire.mac.map((f) => f.slice(0, 120)));
    throw error;
  }
  check("phone reached the encrypted state over the rust relay", phone.state() === "encrypted");
  check("phone learned the Mac display name", phone.displayName() === "Studio Mac", String(phone.displayName()));

  const initialized = await phone.initialize();
  check(
    "phone initialize answered through bridge and codex",
    initialized !== null && initialized !== undefined,
    JSON.stringify(initialized),
  );

  const terminalOutput = [];
  phone.onNotification((envelope) => {
    if (envelope.method === "remodex/terminal/output") terminalOutput.push(String(envelope.params?.data ?? ""));
  });
  const shellStarted = await phone.rpc.request("terminal/start", {});
  check("phone started a shell through the Rust relay", shellStarted?.running === true, JSON.stringify(shellStarted));
  await phone.rpc.request("terminal/write", { data: "echo remodex-e2e-terminal\n" });
  await waitFor(() => terminalOutput.join("").includes("remodex-e2e-terminal"), 5000, "terminal output");
  check(
    "terminal output streamed back to the phone",
    terminalOutput.join("").includes("remodex-e2e-terminal"),
    terminalOutput.join("").slice(0, 160),
  );
  const shellStatus = await phone.rpc.request("terminal/status", {});
  check("terminal status reports buffered output", Number(shellStatus?.bufferedChars) > 0, JSON.stringify(shellStatus));
  await phone.rpc.request("terminal/stop", {});

  if (codex) {
    const threads = await phone.listThreads();
    check(
      "thread/list round-tripped through the real codex app-server",
      threads !== null && threads !== undefined,
      JSON.stringify(threads)?.slice(0, 160),
    );
  }

  // Nothing plaintext may reach the relay: every forwarded frame is an envelope.
  const relaySawPlaintext = [...wire.mac, ...wire.phone].some((frame) => {
    if (!frame.startsWith("{")) return false;
    try {
      const parsed = JSON.parse(frame);
      return parsed.kind === "encryptedEnvelope" ? false : parsed.method !== undefined && parsed.id !== undefined;
    } catch {
      return false;
    }
  });
  check("relay only forwarded handshake frames and opaque envelopes", relaySawPlaintext === false);

  const stats = await (await fetch(`${httpBase}/health`)).json();
  check(
    "relay counted the live Mac and its phone",
    stats.relay.sessions_with_mac >= 1 && stats.relay.sessions_with_clients >= 1,
    JSON.stringify(stats.relay),
  );

  // Trusted reconnect: a second bridge advertises the already-paired phone, so the
  // phone resolves its session id through the Rust relay's signed HTTP endpoint.
  const trustedSessionId = "e2e-session-02";
  const secondBridge = createBridgeSession({
    sessionId: trustedSessionId,
    relayUrl: wsBase,
    displayName: "Studio Mac",
    identity: macIdentity.identity,
    trustedPhones: new MemoryTrustedPhoneStore({
      [phoneIdentity.identity.deviceId]: phoneIdentity.identity.publicKeyB64,
    }),
    codex: codex ? codex.io : { send: () => {}, onMessage: () => {} },
    connector: connectorFor("mac2"),
    account: { readStatus: async () => null },
  });
  sessions.push(secondBridge);
  secondBridge.start();
  await waitFor(
    () => secondBridge.status().connectionStatus === "connected",
    5000,
    "second bridge relay connection",
  );
  await sleep(150);

  const phone2 = createPhoneSession({
    trusted: {
      macDeviceId: macIdentity.identity.deviceId,
      relayUrl: httpBase,
      post,
    },
    identity: phoneIdentity.identity,
    phoneDeviceId: phoneIdentity.identity.deviceId,
    relayUrl: wsBase,
    connector: connectorFor("phone2"),
  });
  sessions.push(phone2);
  phone2.start();
  await waitFor(() => phone2.state() === "encrypted", 15000, "trusted reconnect handshake");
  check("trusted reconnect resolved its session through the rust relay", phone2.state() === "encrypted");
  check("trusted reconnect landed on the advertised session", phone2.sessionId() === trustedSessionId, String(phone2.sessionId()));

  const threadsAfterReconnect = await phone2.listThreads();
  check(
    "trusted reconnect reuses the encrypted channel",
    threadsAfterReconnect !== null && threadsAfterReconnect !== undefined,
    JSON.stringify(threadsAfterReconnect)?.slice(0, 120),
  );

  // Restart fidelity: persist the trusted phone map the way the desktop host does, throw the
  // bridge away, and require a brand new bridge process (new replay epoch, new sockets) to
  // accept the same phone from the saved file.
  const savedTrusted = JSON.stringify(secondBridge.secure.trustedPhoneKeys());
  const trustedStorePath = path.join(tmpdir(), `remodex-trusted-${process.pid}.json`);
  writeFileSync(trustedStorePath, savedTrusted, "utf8");
  secondBridge.stop();
  await sleep(300);
  const reloadedTrusted = JSON.parse(readFileSync(trustedStorePath, "utf8"));
  const restartedSessionId = "e2e-session-03";
  const restartedBridge = createBridgeSession({
    sessionId: restartedSessionId,
    relayUrl: wsBase,
    displayName: "Studio Mac",
    identity: macIdentity.identity,
    trustedPhones: new MemoryTrustedPhoneStore(reloadedTrusted),
    codex: codex ? codex.io : { send: () => {}, onMessage: () => {} },
    connector: connectorFor("mac3"),
    account: { readStatus: async () => null },
    onTrustedPhoneSaved: (phoneDeviceId, publicKey) => {
      writeFileSync(
        trustedStorePath,
        JSON.stringify({ ...reloadedTrusted, [phoneDeviceId]: publicKey }),
        "utf8",
      );
    },
  });
  sessions.push(restartedBridge);
  restartedBridge.start();
  await waitFor(
    () => restartedBridge.status().connectionStatus === "connected",
    5000,
    "restarted bridge relay connection",
  );
  await sleep(150);
  const phone3 = createPhoneSession({
    trusted: { macDeviceId: macIdentity.identity.deviceId, relayUrl: httpBase, post },
    identity: phoneIdentity.identity,
    phoneDeviceId: phoneIdentity.identity.deviceId,
    relayUrl: wsBase,
    connector: connectorFor("phone3"),
  });
  sessions.push(phone3);
  phone3.start();
  await waitFor(() => phone3.state() === "encrypted", 15000, "restarted bridge trusted reconnect");
  check(
    "a restarted bridge accepts the phone from the saved trusted map",
    phone3.state() === "encrypted" && phone3.sessionId() === restartedSessionId,
    `${phone3.state()} ${phone3.sessionId()}`,
  );
  rmSync(trustedStorePath, { force: true });

  // A fresh (untrusted) phone must be refused by the relay's resolve endpoint.
  const strangerIdentity = await generateDeviceIdentity("phone_e2e");
  const healthy = await post(`${httpBase}/v1/trusted/session/resolve`, {
    macDeviceId: macIdentity.identity.deviceId,
    phoneDeviceId: strangerIdentity.identity.deviceId,
    phoneIdentityPublicKey: strangerIdentity.identity.publicKeyB64,
    nonce: "e2e-nonce-1",
    timestamp: Date.now(),
    signature: Buffer.alloc(64).toString("base64"),
  });
  check(
    "relay refuses an untrusted phone",
    healthy.status === 403 && healthy.body.code === "phone_not_trusted",
    JSON.stringify(healthy),
  );

  for (const session of sessions) {
    session.stop?.();
  }
  await sleep(100);
} catch (error) {
  failures += 1;
  console.log(`  FAIL harness threw :: ${error?.stack ?? error}`);
} finally {
  for (const session of sessions) {
    try {
      session.stop?.();
    } catch {
      // ignore shutdown races
    }
  }
  if (codex) codex.child.kill();
  if (relay) relay.child.kill();
}

function connectorFor(label) {
  const log = wire[label] ?? (wire[label] = []);
  return nodeConnector(log);
}

if (failures === 0) {
  console.log("e2e harness passed");
  process.exit(0);
}
console.log(`e2e harness failed: ${failures} check(s)`);
process.exit(1);
