// End-to-end bridge session test: phone handshake -> E2EE -> router -> Codex and back.
//
// The relay socket is injected, so no timers or real network are needed: every
// frame travels the same code path the real bridge uses (`handleRelayFrame`).

import { test, expect } from "nsh/test";
import { createBridgeSession } from "../src/bridge/session";
import { generateDeviceIdentity } from "../src/secure/keys";
import {
  startPhoneHandshake,
  finishPhoneHandshake,
  createPhoneChannel,
  buildResumeState,
} from "../src/secure/phone";
import type { PairingPayload } from "../src/secure/protocol";
import type { RelaySocketLike } from "../src/relay/client";
import { createGitOperations } from "../src/bridge/git";
import { createThreadRuntimeSettingsStore } from "../src/bridge/runtime-settings";
import { createThreadProvenanceEnricher, createWorktreeOriginEnricher } from "../src/bridge/thread-meta";
import { createGitHandler } from "../src/bridge/local-handlers";
import { createPendingAuthLoginStore } from "../src/bridge/pending-login";

interface CapturedRelay {
  /** Frames the bridge wrote towards the phone. */
  toPhone: string[];
  headers: Record<string, string>;
  connector: (url: string, headers: Record<string, string>) => Promise<RelaySocketLike>;
}

function captureRelay(): CapturedRelay {
  const captured: CapturedRelay = {
    toPhone: [],
    headers: {},
    connector: (url, headers) => {
      captured.headers = headers;
      const socket: RelaySocketLike = {
        write: (data: string) => {
          captured.toPhone.push(data);
          return Promise.resolve();
        },
        read: () => new Promise<string | Uint8Array | null>(() => undefined),
        close: () => Promise.resolve(),
        closeCode: 1000,
        closeReason: "",
      };
      return Promise.resolve(socket);
    },
  };
  return captured;
}

function fakeCodex() {
  const sent: string[] = [];
  let handler: ((raw: string) => void) | null = null;
  return {
    sent,
    io: {
      send(text: string) {
        sent.push(text);
      },
      onMessage(next: (raw: string) => void) {
        handler = next;
      },
    },
    emit(raw: string) {
      handler?.(raw);
    },
  };
}

const kinds = (frames: string[]): string[] => frames.map((frame) => String(JSON.parse(frame).kind));

test("a phone pairs, handshakes and reaches Codex through the bridge", async () => {
  const macIdentity = (await generateDeviceIdentity("dev_mac_session")).identity;
  const phoneIdentity = (await generateDeviceIdentity("dev_phone_session")).identity;
  const relay = captureRelay();
  const codex = fakeCodex();
  const statuses: unknown[] = [];

  const session = createBridgeSession({
    sessionId: "sess-1",
    relayUrl: "wss://relay.example.com",
    displayName: "Studio Mac",
    identity: macIdentity,
    codex: codex.io,
    connector: relay.connector,
    account: { readStatus: () => Promise.resolve({ status: "authenticated" }) },
    onStatus: (status) => statuses.push(status),
    now: () => 1_700_000_000_000,
    bridgeVersion: "4.0.0",
  });
  session.start();

  const pairing = JSON.parse(session.pairingPayloadText()) as PairingPayload;
  expect(pairing.v).toBe(2);
  expect(pairing.sessionId).toBe("sess-1");
  expect(pairing.macDeviceId).toBe(macIdentity.deviceId);
  expect(pairing.relay).toBe("wss://relay.example.com");
  expect(pairing.displayName).toBe("Studio Mac");
  expect(session.isEncrypted()).toBe(false);
  expect(relay.headers["x-role"]).toBe("mac");
  expect(relay.headers["x-mac-device-id"]).toBe(macIdentity.deviceId);
  expect(relay.headers["x-mac-identity-public-key"]).toBe(macIdentity.publicKeyB64);

  const pending = await startPhoneHandshake({
    pairing,
    identity: phoneIdentity,
    phoneDeviceId: phoneIdentity.deviceId,
    now: 1_700_000_000_000,
  });

  await session.handleRelayFrame(JSON.stringify(pending.clientHello));
  await session.settle();
  expect(kinds(relay.toPhone)).toEqual(["serverHello"]);
  const serverHello = JSON.parse(relay.toPhone[0]);
  expect(serverHello.sessionId).toBe("sess-1");
  expect(serverHello.macDeviceId).toBe(macIdentity.deviceId);
  expect(serverHello.handshakeMode).toBe("qr_bootstrap");

  const completed = await finishPhoneHandshake(
    pending,
    serverHello,
    phoneIdentity,
    1_700_000_000_000,
  );
  const channel = createPhoneChannel(completed);

  await session.handleRelayFrame(JSON.stringify(completed.clientAuth));
  await session.settle();
  expect(kinds(relay.toPhone)).toEqual([
    "serverHello",
    // Pairing a new phone advertises the trust to the relay so it will hand out
    // this session id on a later trusted reconnect.
    "relayMacRegistration",
    "secureReady",
  ]);
  const registration = JSON.parse(relay.toPhone[1]);
  expect(registration.kind).toBe("relayMacRegistration");
  expect(registration.registration.trustedPhoneDeviceId).toBe(phoneIdentity.deviceId);
  expect(registration.registration.trustedPhonePublicKey).toBe(phoneIdentity.publicKeyB64);
  expect(registration.registration.sessionId).toBe("sess-1");
  expect(JSON.parse(relay.toPhone[2]).macDeviceId).toBe(macIdentity.deviceId);
  expect(session.isEncrypted()).toBe(true);

  // The phone announces its replay cursor; live payloads flow from here on.
  await session.handleRelayFrame(JSON.stringify(buildResumeState(completed, 0)));
  await session.settle();

  // Phone -> bridge -> Codex.
  const request = JSON.stringify({ id: 1, method: "thread/list", params: { limit: 5 } });
  await session.handleRelayFrame(JSON.stringify(await channel.encryptText(request)));
  expect(codex.sent).toEqual([request]);

  // Codex -> bridge -> phone, encrypted with an envelope the phone can open.
  const framesBefore = relay.toPhone.length;
  codex.emit(JSON.stringify({ method: "thread/started", params: { threadId: "t-1" } }));
  await session.settle();
  expect(relay.toPhone.length).toBe(framesBefore + 1);
  const outbound = JSON.parse(relay.toPhone[relay.toPhone.length - 1]);
  expect(outbound.kind).toBe("encryptedEnvelope");
  expect(outbound.sender).toBe("mac");
  expect(outbound.keyEpoch).toBe(1);
  const decrypted = await channel.decryptEnvelope(outbound);
  const notification = JSON.parse(decrypted.payloadText);
  expect(notification.method).toBe("thread/started");
  expect(notification.params.threadId).toBe("t-1");

  // Codex responses keep their id and flow back through the same channel.
  const responseBefore = relay.toPhone.length;
  codex.emit(JSON.stringify({ id: 1, result: { data: [{ id: "t-1" }] } }));
  await session.settle();
  const replyFrame = JSON.parse(relay.toPhone[relay.toPhone.length - 1]);
  expect(relay.toPhone.length).toBe(responseBefore + 1);
  const reply = JSON.parse((await channel.decryptEnvelope(replyFrame)).payloadText);
  expect(reply.id).toBe(1);
  expect(reply.result.data[0].id).toBe("t-1");

  // A cold bridge forwards the first `initialize` to app-server...
  const initEnvelope = await channel.encryptText(JSON.stringify({
    id: 2,
    method: "initialize",
    params: { clientInfo: { name: "codexmobile_ios", version: "2.3.0" } },
  }));
  await session.handleRelayFrame(JSON.stringify(initEnvelope));
  await session.settle();
  expect(codex.sent.length).toBe(2);
  expect(codex.sent[1]).toContain("initialize");

  // ...then remembers the app-server capabilities and answers locally.
  const initResponse = JSON.stringify({ id: 2, result: { userAgent: "codex-app-server/1.2.3" } });
  codex.emit(initResponse);
  await session.settle();
  const warmReply = JSON.parse(
    (await channel.decryptEnvelope(JSON.parse(relay.toPhone[relay.toPhone.length - 1]))).payloadText,
  );
  expect(warmReply.id).toBe(2);
  expect(warmReply.result.userAgent).toBe("codex-app-server/1.2.3");
  expect(warmReply.result.remodexRuntimeSettingsVersion).toBe(2);

  const secondInit = await channel.encryptText(JSON.stringify({
    id: 3,
    method: "initialize",
    params: { clientInfo: { name: "remodex" } },
  }));
  await session.handleRelayFrame(JSON.stringify(secondInit));
  await session.settle();
  const managedReply = JSON.parse(
    (await channel.decryptEnvelope(JSON.parse(relay.toPhone[relay.toPhone.length - 1]))).payloadText,
  );
  expect(managedReply.id).toBe(3);
  expect(managedReply.result.bridgeManaged).toBe(true);
  expect(codex.sent.length).toBe(2);

  session.stop();
  expect(statuses.length).toBeGreaterThan(0);
});

test("bridge enforces the iPhone app compatibility gate for codexmobile_ios", async () => {
  const macIdentity = (await generateDeviceIdentity("dev_mac_gate")).identity;
  const phoneIdentity = (await generateDeviceIdentity("dev_phone_gate")).identity;
  const relay = captureRelay();
  const codex = fakeCodex();
  const warnings: string[] = [];

  const session = createBridgeSession({
    sessionId: "sess-gate",
    relayUrl: "wss://relay.example.com",
    displayName: "Mac",
    identity: macIdentity,
    codex: codex.io,
    connector: relay.connector,
    account: { readStatus: () => Promise.resolve(null) },
    now: () => 1_700_000_000_000,
    bridgeVersion: "2.4.0",
    onCompatibilityWarning: (message) => warnings.push(message),
  });
  session.start();
  const pairing = JSON.parse(session.pairingPayloadText()) as PairingPayload;
  const pending = await startPhoneHandshake({
    pairing,
    identity: phoneIdentity,
    phoneDeviceId: phoneIdentity.deviceId,
    now: 1_700_000_000_000,
  });
  await session.handleRelayFrame(JSON.stringify(pending.clientHello));
  await session.settle();
  const completed = await finishPhoneHandshake(
    pending,
    JSON.parse(relay.toPhone[relay.toPhone.length - 1]),
    phoneIdentity,
    1_700_000_000_000,
  );
  const channel = createPhoneChannel(completed);
  await session.handleRelayFrame(JSON.stringify(completed.clientAuth));
  await session.settle();
  await session.handleRelayFrame(JSON.stringify(buildResumeState(completed, 0)));
  await session.settle();

  // Bridge 2.4.0 requires iPhone 2.0 or newer: a 1.9 app is rejected locally.
  const legacy = await channel.encryptText(JSON.stringify({
    id: 7,
    method: "initialize",
    params: { clientInfo: { name: "codexmobile_ios", version: "1.9" } },
  }));
  await session.handleRelayFrame(JSON.stringify(legacy));
  await session.settle();
  const rejection = JSON.parse(
    (await channel.decryptEnvelope(JSON.parse(relay.toPhone[relay.toPhone.length - 1]))).payloadText,
  );
  expect(rejection.id).toBe(7);
  expect(rejection.error.code).toBe(-32001);
  expect(rejection.error.data.errorCode).toBe("ios_app_update_required");
  expect(codex.sent.length).toBe(0);
  expect(warnings.length).toBe(1);
});

test("bridge routes git actions locally without Codex", async () => {
  const macIdentity = (await generateDeviceIdentity("dev_mac_git")).identity;
  const phoneIdentity = (await generateDeviceIdentity("dev_phone_git")).identity;
  const relay = captureRelay();
  const codex = fakeCodex();
  const commands: string[] = [];
  const git = createGitOperations({
    runGit: (args) => {
      const command = args.join(" ");
      commands.push(command);
      if (command === "rev-parse --is-inside-work-tree") {
        return Promise.resolve({ stdout: "true\n", stderr: "" });
      }
      if (command === "rev-parse --show-toplevel") return Promise.resolve({ stdout: "/repo\n", stderr: "" });
      if (command === "rev-parse HEAD") return Promise.resolve({ stdout: "abc123\n", stderr: "" });
      if (command === "status --porcelain=v1 -b") {
        return Promise.resolve({ stdout: "## main...origin/main [ahead 1]\n M src/a.ts\n", stderr: "" });
      }
      if (command === "diff --numstat HEAD") return Promise.resolve({ stdout: "3\t1\tsrc/a.ts\n", stderr: "" });
      return Promise.resolve({ stdout: "", stderr: "" });
    },
    isDirectory: () => true,
  });

  const session = createBridgeSession({
    sessionId: "sess-git",
    relayUrl: "wss://relay.example.com",
    displayName: "Mac",
    identity: macIdentity,
    codex: codex.io,
    connector: relay.connector,
    account: { readStatus: () => Promise.resolve(null) },
    extraHandlers: [createGitHandler(git)],
    now: () => 1_700_000_000_000,
    startWarm: true,
  });
  session.start();
  const pairing = JSON.parse(session.pairingPayloadText()) as PairingPayload;
  const pending = await startPhoneHandshake({
    pairing,
    identity: phoneIdentity,
    phoneDeviceId: phoneIdentity.deviceId,
    now: 1_700_000_000_000,
  });
  await session.handleRelayFrame(JSON.stringify(pending.clientHello));
  await session.settle();
  const completed = await finishPhoneHandshake(
    pending,
    JSON.parse(relay.toPhone[relay.toPhone.length - 1]),
    phoneIdentity,
    1_700_000_000_000,
  );
  const channel = createPhoneChannel(completed);
  await session.handleRelayFrame(JSON.stringify(completed.clientAuth));
  await session.settle();
  await session.handleRelayFrame(JSON.stringify(buildResumeState(completed, 0)));
  await session.settle();

  const before = relay.toPhone.length;
  const envelope = await channel.encryptText(JSON.stringify({
    id: 9,
    method: "git/status",
    params: { cwd: "/repo" },
  }));
  await session.handleRelayFrame(JSON.stringify(envelope));
  await session.settle();
  const replyFrames = relay.toPhone.slice(before);
  expect(replyFrames.length).toBe(1);
  const reply = JSON.parse((await channel.decryptEnvelope(JSON.parse(replyFrames[0]))).payloadText);
  expect(reply.id).toBe(9);
  expect(reply.result.isRepo).toBe(true);
  expect(reply.result.branch).toBe("main");
  expect(reply.result.ahead).toBe(1);
  expect(reply.result.dirty).toBe(true);
  expect(codex.sent.length).toBe(0);
  expect(commands.length).toBeGreaterThan(0);

  // Unknown methods still fall through to the Codex transport.
  const forwarded = await channel.encryptText(JSON.stringify({ id: 10, method: "thread/read", params: {} }));
  await session.handleRelayFrame(JSON.stringify(forwarded));
  await session.settle();
  expect(codex.sent.length).toBe(1);
});

test("thread/list replies hand the phone the stored runtime settings", async () => {
  const macIdentity = (await generateDeviceIdentity("dev_mac_settings")).identity;
  const phoneIdentity = (await generateDeviceIdentity("dev_phone_settings")).identity;
  const relay = captureRelay();
  const codex = fakeCodex();
  const store = createThreadRuntimeSettingsStore({ now: () => 5, randomId: () => "epoch" });
  store.commit("t-1", { model: "gpt-5", effort: "high", serviceTier: "priority" }, { source: "phone" });

  const session = createBridgeSession({
    sessionId: "sess-settings",
    relayUrl: "wss://relay.example.com",
    displayName: "Mac",
    identity: macIdentity,
    codex: codex.io,
    connector: relay.connector,
    account: { readStatus: () => Promise.resolve(null) },
    readThreadSettings: (threadId) => store.get(threadId),
    now: () => 1_700_000_000_000,
    startWarm: true,
  });
  session.start();
  const pairing = JSON.parse(session.pairingPayloadText()) as PairingPayload;
  const pending = await startPhoneHandshake({
    pairing,
    identity: phoneIdentity,
    phoneDeviceId: phoneIdentity.deviceId,
    now: 1_700_000_000_000,
  });
  await session.handleRelayFrame(JSON.stringify(pending.clientHello));
  await session.settle();
  const completed = await finishPhoneHandshake(
    pending,
    JSON.parse(relay.toPhone[relay.toPhone.length - 1]),
    phoneIdentity,
    1_700_000_000_000,
  );
  const channel = createPhoneChannel(completed);
  await session.handleRelayFrame(JSON.stringify(completed.clientAuth));
  await session.settle();
  await session.handleRelayFrame(JSON.stringify(buildResumeState(completed, 0)));
  await session.settle();

  const before = relay.toPhone.length;
  const envelope = await channel.encryptText(JSON.stringify({ id: 11, method: "thread/list", params: {} }));
  await session.handleRelayFrame(JSON.stringify(envelope));
  await session.settle();
  expect(codex.sent.length).toBe(1);
  codex.emit(JSON.stringify({
    id: 11,
    result: { data: [{ id: "t-1", title: "Refactor" }, { id: "t-2", title: "Review" }] },
  }));
  await session.settle();

  const reply = JSON.parse((await channel.decryptEnvelope(JSON.parse(relay.toPhone[relay.toPhone.length - 1]))).payloadText);
  expect(reply.id).toBe(11);
  expect(reply.result.data[0].runtimeSettings.model).toBe("gpt-5");
  expect(reply.result.data[0].runtimeSettings.serviceTier).toBe("priority");
  expect(reply.result.data[0].serviceTier).toBe("fast");
  expect(reply.result.data[0].model).toBe("gpt-5");
  expect(reply.result.data[1].runtimeSettings).toBe(undefined);
  expect(relay.toPhone.length).toBe(before + 1);
});

test("the bridge annotates thread rows with provenance and worktree origin before relaying", async () => {
  const macIdentity = (await generateDeviceIdentity("dev_mac_meta")).identity;
  const phoneIdentity = (await generateDeviceIdentity("dev_phone_meta")).identity;
  const relay = captureRelay();
  const codex = fakeCodex();
  const fs = {
    readHead: (path: string, _maxBytes: number) =>
      Promise.resolve(path.includes("th-9")
        ? `${JSON.stringify({ type: "session_meta", payload: { id: "th-9", forked_from_id: "th-1", thread_source: "automation" } })}\n`
        : ""),
    readText: (path: string) =>
      path.endsWith("/worktrees/tok/repo/.git")
        ? Promise.resolve("gitdir: /work/repo/.git/worktrees/repo\n")
        : Promise.reject(new Error("ENOENT")),
    isDirectory: () => Promise.resolve(false),
  };
  const worktreesRoots = ["/home/.codex/worktrees"];
  const session = createBridgeSession({
    sessionId: "sess-meta",
    relayUrl: "wss://relay.example.com",
    displayName: "Mac",
    identity: macIdentity,
    codex: codex.io,
    connector: relay.connector,
    account: { readStatus: () => Promise.resolve(null) },
    provenanceEnricher: createThreadProvenanceEnricher({ fs }),
    worktreeOriginEnricher: createWorktreeOriginEnricher({ fs, worktreesRoots }),
    now: () => 1_700_000_000_000,
    startWarm: true,
  });
  session.start();
  const pairing = JSON.parse(session.pairingPayloadText()) as PairingPayload;
  const pending = await startPhoneHandshake({
    pairing,
    identity: phoneIdentity,
    phoneDeviceId: phoneIdentity.deviceId,
    now: 1_700_000_000_000,
  });
  await session.handleRelayFrame(JSON.stringify(pending.clientHello));
  await session.settle();
  const completed = await finishPhoneHandshake(
    pending,
    JSON.parse(relay.toPhone[relay.toPhone.length - 1]),
    phoneIdentity,
    1_700_000_000_000,
  );
  const channel = createPhoneChannel(completed);
  await session.handleRelayFrame(JSON.stringify(completed.clientAuth));
  await session.settle();
  await session.handleRelayFrame(JSON.stringify(buildResumeState(completed, 0)));
  await session.settle();

  const envelope = await channel.encryptText(JSON.stringify({ id: 21, method: "thread/list", params: {} }));
  await session.handleRelayFrame(JSON.stringify(envelope));
  await session.settle();
  codex.emit(JSON.stringify({
    id: 21,
    result: {
      data: [
        { id: "th-9", path: "/sessions/th-9.jsonl", cwd: "/home/.codex/worktrees/tok/repo" },
        { id: "th-10", path: "/sessions/th-10.jsonl", cwd: "/work/plain" },
      ],
    },
  }));
  await session.settle();

  const reply = JSON.parse((await channel.decryptEnvelope(JSON.parse(relay.toPhone[relay.toPhone.length - 1]))).payloadText);
  expect(reply.result.data[0].forkedFromId).toBe("th-1");
  expect(reply.result.data[0].threadSource).toBe("automation");
  expect(reply.result.data[0].worktreeOriginPath).toBe("/work/repo");
  expect(reply.result.data[1].forkedFromId).toBe(undefined);
  expect(reply.result.data[1].worktreeOriginPath).toBe(undefined);
});

test("a sign-in in flight reaches account status and clears when the flow settles", async () => {
  const macIdentity = (await generateDeviceIdentity("dev_mac_login")).identity;
  const phoneIdentity = (await generateDeviceIdentity("dev_phone_login")).identity;
  const relay = captureRelay();
  const codex = fakeCodex();
  const pendingLogin = createPendingAuthLoginStore({ now: () => 1_700_000_000_000 });

  const session = createBridgeSession({
    sessionId: "sess-login",
    relayUrl: "wss://relay.example.com",
    displayName: "Mac",
    identity: macIdentity,
    codex: codex.io,
    connector: relay.connector,
    pendingLogin,
    // An account that needs a token is what makes `pending_login` visible.
    account: {
      readStatus: () =>
        Promise.resolve({
          status: pendingLogin.isInFlight() ? "pending_login" : "expired",
          loginInFlight: pendingLogin.isInFlight(),
          requiresOpenaiAuth: true,
        }),
    },
    now: () => 1_700_000_000_000,
    bridgeVersion: "4.0.0",
  });
  session.start();
  const pairing = JSON.parse(session.pairingPayloadText()) as PairingPayload;
  const pending = await startPhoneHandshake({
    pairing,
    identity: phoneIdentity,
    phoneDeviceId: phoneIdentity.deviceId,
    now: 1_700_000_000_000,
  });
  await session.handleRelayFrame(JSON.stringify(pending.clientHello));
  await session.settle();
  const completed = await finishPhoneHandshake(
    pending,
    JSON.parse(relay.toPhone[relay.toPhone.length - 1]),
    phoneIdentity,
    1_700_000_000_000,
  );
  const channel = createPhoneChannel(completed);
  await session.handleRelayFrame(JSON.stringify(completed.clientAuth));
  await session.settle();
  await session.handleRelayFrame(JSON.stringify(buildResumeState(completed, 0)));
  await session.settle();

  const readStatus = async (): Promise<Record<string, unknown>> => {
    const before = relay.toPhone.length;
    await session.handleRelayFrame(JSON.stringify(await channel.encryptText(
      JSON.stringify({ id: 41, method: "account/status/read", params: {} }),
    )));
    await session.settle();
    const reply = JSON.parse(
      (await channel.decryptEnvelope(JSON.parse(relay.toPhone[relay.toPhone.length - 1]))).payloadText,
    );
    expect(relay.toPhone.length).toBe(before + 1);
    return reply.result as Record<string, unknown>;
  };

  // Codex answers the start itself; the bridge only watches that reply.
  await session.handleRelayFrame(JSON.stringify(await channel.encryptText(
    JSON.stringify({ id: 40, method: "account/login/start", params: { type: "chatgpt" } }),
  )));
  await session.settle();
  codex.emit(JSON.stringify({
    id: 40,
    result: { loginId: "login_1", authUrl: "https://auth/secret" },
  }));
  await session.settle();
  expect(pendingLogin.isInFlight()).toBe(true);

  const inFlight = await readStatus();
  expect(inFlight.status).toBe("pending_login");
  expect(inFlight.loginInFlight).toBe(true);

  // The completion notification settles it, so the next read is a plain status.
  codex.emit(JSON.stringify({
    method: "account/login/completed",
    params: { loginId: "login_1", success: true },
  }));
  await session.settle();
  expect(pendingLogin.isInFlight()).toBe(false);
  const settled = await readStatus();
  expect(settled.status).toBe("expired");
  expect(settled.loginInFlight).toBe(false);

  session.stop();
});
