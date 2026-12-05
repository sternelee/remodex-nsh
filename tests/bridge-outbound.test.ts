// Bridge outbound + locally answered requests, exercised through a real handshake.
//
// Everything below travels the production path: phone envelope in, router,
// Codex or a local handler, then an encrypted envelope back to the phone.

import { test, expect } from "nsh/test";
import { createBridgeSession } from "../src/bridge/session";
import { generateDeviceIdentity } from "../src/secure/keys";
import {
  buildResumeState,
  createPhoneChannel,
  finishPhoneHandshake,
  startPhoneHandshake,
} from "../src/secure/phone";
import type { PairingPayload } from "../src/secure/protocol";
import type { RelaySocketLike } from "../src/relay/client";
import type { SecureChannel } from "../src/secure/phone";
import { createProjectHandler, createThreadContextHandler } from "../src/bridge/local-handlers";
import { createProjectOperations } from "../src/bridge/project";

function captureRelay() {
  const toPhone: string[] = [];
  const connector = (_url: string, _headers: Record<string, string>): Promise<RelaySocketLike> =>
    Promise.resolve({
      write: (data: string) => {
        toPhone.push(data);
        return Promise.resolve();
      },
      read: () => new Promise<string | Uint8Array | null>(() => undefined),
      close: () => Promise.resolve(),
      closeCode: 1000,
      closeReason: "",
    } satisfies RelaySocketLike);
  return { toPhone, connector };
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

/** Pairs a phone with a fresh bridge and returns the live channel. */
async function pair(extra: Record<string, unknown> = {}) {
  const macIdentity = (await generateDeviceIdentity("dev_mac_out")).identity;
  const phoneIdentity = (await generateDeviceIdentity("dev_phone_out")).identity;
  const relay = captureRelay();
  const codex = fakeCodex();
  const session = createBridgeSession({
    sessionId: "sess-out",
    relayUrl: "wss://relay.example.com",
    displayName: "Outbound Mac",
    identity: macIdentity,
    codex: codex.io,
    connector: relay.connector,
    account: { readStatus: () => Promise.resolve({ status: "authenticated" }) },
    now: () => 1_700_000_000_000,
    bridgeVersion: "4.0.0",
    ...extra,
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
  await session.handleRelayFrame(JSON.stringify(completed.clientAuth));
  await session.settle();
  await session.handleRelayFrame(JSON.stringify(buildResumeState(completed, 0)));
  await session.settle();
  return { session, relay, codex, channel: createPhoneChannel(completed) };
}

/** Decrypts the newest encrypted frame the bridge sent. */
async function lastPayload<T>(relay: { toPhone: string[] }, channel: SecureChannel): Promise<T> {
  const frame = JSON.parse(relay.toPhone[relay.toPhone.length - 1]);
  expect(frame.kind).toBe("encryptedEnvelope");
  const opened = await channel.decryptEnvelope(frame);
  return JSON.parse(opened.payloadText) as T;
}

test("codex notifications reach the phone in order and keep their payload", async () => {
  const { session, relay, codex, channel } = await pair();
  codex.emit(JSON.stringify({ method: "turn/started", params: { threadId: "t-1", turnId: "turn-1" } }));
  await session.settle();
  codex.emit(JSON.stringify({ method: "item/completed", params: { threadId: "t-1", item: { id: "i-1", type: "message" } } }));
  await session.settle();

  const envelopes = relay.toPhone.filter((frame) => frame.includes("ciphertext"));
  expect(envelopes.length).toBe(2);
  const first = JSON.parse((await channel.decryptEnvelope(JSON.parse(envelopes[0]))).payloadText);
  const second = JSON.parse((await channel.decryptEnvelope(JSON.parse(envelopes[1]))).payloadText);
  expect(first.method).toBe("turn/started");
  expect(second.method).toBe("item/completed");
  expect(second.params.item.id).toBe("i-1");
  // Each envelope decrypts once: the phone rejects replayed counters, so the
  // test never opens the same frame twice.
  expect(first.id === undefined || typeof first.id === "number" || typeof first.id === "string").toBe(true);
});

test("a thread/read style reply keeps its thread payload readable", async () => {
  const { session, relay, codex, channel } = await pair();
  const request = JSON.stringify({
    id: 11,
    method: "thread/read",
    params: { threadId: "t-9", includeTurns: true },
  });
  await session.handleRelayFrame(JSON.stringify(await channel.encryptText(request)));
  expect(codex.sent).toEqual([request]);

  codex.emit(JSON.stringify({
    id: 11,
    result: { thread: { id: "t-9", title: "Refactor", turns: [{ id: "turn-1", items: [] }] } },
  }));
  await session.settle();
  const reply = await lastPayload<{ id: number; result: { thread: { id: string; turns: unknown[] } } }>(relay, channel);
  expect(reply.id).toBe(11);
  expect(reply.result.thread.id).toBe("t-9");
  expect(reply.result.thread.turns.length).toBe(1);
});

test("runtime settings updates are pushed to the phone", async () => {
  const { session, relay, channel } = await pair();
  session.notifyPhone("remodex/runtimeSettings/updated", {
    threadId: "t-3",
    runtimeSettings: { model: "gpt-5-codex", reasoningEffort: "high" },
  });
  await session.settle();
  const pushed = await lastPayload<{ method: string; params: { threadId: string; runtimeSettings: Record<string, unknown> } }>(relay, channel);
  expect(pushed.method).toBe("remodex/runtimeSettings/updated");
  expect(pushed.params.threadId).toBe("t-3");
  expect(pushed.params.runtimeSettings.model).toBe("gpt-5-codex");
});

test("folder browsing and context reads are answered by the bridge, not Codex", async () => {
  const files: Record<string, string[]> = {
    "/Users/dev": ["Developer"],
    "/Users/dev/Developer": ["remodex"],
    "/Users/dev/Developer/remodex": [],
  };
  const project = createProjectOperations({
    fs: {
      async realpath(path: string) {
        return path;
      },
      async stat(path: string) {
        return files[path] ? { isDirectory: true } : null;
      },
      async readdir(path: string) {
        return (files[path] ?? []).map((name) => ({ name, isDirectory: true, isSymbolicLink: false }));
      },
      async mkdir(path: string) {
        files[path] = [];
      },
    },
    homeDir: "/Users/dev",
  });
  const { session, relay, codex, channel } = await pair({
    extraHandlers: [
      createProjectHandler(project),
      createThreadContextHandler({
        read: (params) =>
          Promise.resolve({
            rolloutPath: `/rollouts/${params.threadId}.jsonl`,
            usage: { tokensUsed: 8_100, tokenLimit: 100_000 },
          }),
      }),
    ],
  });

  await session.handleRelayFrame(JSON.stringify(
    await channel.encryptText(JSON.stringify({ id: 21, method: "project/listDirectory", params: { path: "/Users/dev" } })),
  ));
  await session.settle();
  const listing = await lastPayload<{ id: number; result: { path: string; entries: { name: string }[] } }>(relay, channel);
  expect(listing.id).toBe(21);
  expect(listing.result.path).toBe("/Users/dev");
  expect(listing.result.entries.map((entry) => entry.name)).toEqual(["Developer"]);

  await session.handleRelayFrame(JSON.stringify(
    await channel.encryptText(JSON.stringify({ id: 22, method: "thread/contextWindow/read", params: { threadId: "t-1" } })),
  ));
  await session.settle();
  const context = await lastPayload<{ id: number; result: { threadId: string; usage: { tokensUsed: number; tokenLimit: number }; rolloutPath: string } }>(relay, channel);
  expect(context.id).toBe(22);
  expect(context.result.threadId).toBe("t-1");
  expect(context.result.usage.tokensUsed).toBe(8_100);
  expect(context.result.rolloutPath).toBe("/rollouts/t-1.jsonl");
  // Local handlers answer without ever waking the Codex runtime.
  expect(codex.sent.length).toBe(0);
  session.stop();
});
