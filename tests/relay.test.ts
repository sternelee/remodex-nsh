// Tests for relay URL handling, registration headers, the socket client and
// trusted-session resolution.

import { test, expect } from "nsh/test";
import { createMemoryRelay, relaySessionIdOf } from "../src/client/memory-relay";
import {
  parseRelayEndpoints,
  buildRelaySocketUrl,
  buildTrustedResolveUrl,
  buildPairingCodeResolveUrl,
  isValidRelaySessionId,
  normalizeShortPairingCode,
  formatPairingCode,
  classifyRelayClose,
  shouldReconnectAfterClose,
  RELAY_CLOSE_CODE,
} from "../src/relay/url";
import {
  buildMacRelayHeaders,
  buildMacRegistrationMessage,
  parseMacRegistrationMessage,
  normalizeMacRegistration,
} from "../src/relay/registration";
import { createRelayClient, type RelaySocketLike } from "../src/relay/client";
import {
  buildTrustedResolveRequest,
  resolveTrustedSession,
  isResolveTimestampFresh,
  RelayResolveError,
} from "../src/relay/trusted-session";
import { generateIdentityKeyPair, importIdentity, verifySignature } from "../src/secure/keys";
import { buildTrustedSessionResolveBytes } from "../src/secure/protocol";
import { fromBase64 } from "../src/core/encoding";

test("relay endpoints normalize every scheme", () => {
  expect(parseRelayEndpoints("wss://relay.example.com/")).toEqual({
    httpBase: "https://relay.example.com",
    socketBase: "wss://relay.example.com",
  });
  expect(parseRelayEndpoints("https://relay.example.com:8443/base/")).toEqual({
    httpBase: "https://relay.example.com:8443/base",
    socketBase: "wss://relay.example.com:8443/base",
  });
  expect(parseRelayEndpoints("ws://127.0.0.1:9001")).toEqual({
    httpBase: "http://127.0.0.1:9001",
    socketBase: "ws://127.0.0.1:9001",
  });
  expect(parseRelayEndpoints("relay.example.com").socketBase).toBe("wss://relay.example.com");
  try {
    parseRelayEndpoints("ftp://relay.example.com");
    expect("unreachable").toBe("threw");
  } catch (error) {
    expect((error as Error).message).toContain("http(s) or ws(s)");
  }
});

test("relay URLs carry role and session", () => {
  expect(buildRelaySocketUrl("wss://relay.example.com", "sess-1", "mac"))
    .toBe("wss://relay.example.com/relay/sess-1?role=mac");
  expect(buildRelaySocketUrl("https://relay.example.com/", "a b", "iphone"))
    .toBe("wss://relay.example.com/relay/a%20b?role=iphone");
  expect(buildTrustedResolveUrl("wss://relay.example.com")).toBe("https://relay.example.com/v1/trusted/session/resolve");
  expect(buildPairingCodeResolveUrl("wss://relay.example.com")).toBe("https://relay.example.com/v1/pairing/code/resolve");
});

test("session ids and pairing codes are validated", () => {
  expect(isValidRelaySessionId("abc_DEF-123.~")).toBe(true);
  expect(isValidRelaySessionId("")).toBe(false);
  expect(isValidRelaySessionId("bad/id")).toBe(false);
  expect(normalizeShortPairingCode(" abcd-efgh ")).toBe("ABCDEFGH");
  expect(normalizeShortPairingCode("abc")).toBe("");
  expect(normalizeShortPairingCode("ABCDEFGHIJKLM")).toBe("");
  expect(formatPairingCode("abcdefgh")).toBe("ABCD-EFGH");
  expect(formatPairingCode("abcdefghijkl")).toBe("ABCD-EFGH-IJKL");
});

test("close codes map to recovery decisions", () => {
  expect(classifyRelayClose(RELAY_CLOSE_CODE.macReplaced)).toBe("mac_replaced");
  expect(classifyRelayClose(RELAY_CLOSE_CODE.sessionUnavailable)).toBe("session_unavailable");
  expect(classifyRelayClose(RELAY_CLOSE_CODE.iphoneReplaced)).toBe("phone_replaced");
  expect(classifyRelayClose(RELAY_CLOSE_CODE.macAbsenceBufferFull)).toBe("mac_absence_buffer_full");
  expect(classifyRelayClose(1006)).toBe("transport_error");
  expect(shouldReconnectAfterClose("mac_replaced")).toBe(true);
  expect(shouldReconnectAfterClose("session_unavailable")).toBe(false);
  expect(shouldReconnectAfterClose("phone_replaced")).toBe(false);
});

test("mac registration headers omit empty fields", () => {
  const headers = buildMacRelayHeaders({
    sessionId: "s1",
    macDeviceId: "mac-1",
    macIdentityPublicKey: "pk",
    displayName: "Studio",
    trustedPhoneDeviceId: "phone-1",
    trustedPhonePublicKey: "phone-pk",
    pairingCode: "abcd-efgh",
    pairingVersion: 2,
    pairingExpiresAt: 1_700_000_000_000,
  });
  expect(headers["x-role"]).toBe("mac");
  expect(headers["x-mac-device-id"]).toBe("mac-1");
  expect(headers["x-machine-name"]).toBe("Studio");
  expect(headers["x-pairing-code"]).toBe("ABCDEFGH");
  expect(headers["x-pairing-expires-at"]).toBe("1700000000000");
  const sparse = buildMacRelayHeaders({ macDeviceId: "mac-2" });
  expect(sparse["x-machine-name"]).toBe(undefined);
  expect(sparse["x-trusted-phone-device-id"]).toBe(undefined);
});

test("registration control messages round-trip", () => {
  const message = buildMacRegistrationMessage({
    sessionId: "s1",
    macDeviceId: "mac-1",
    displayName: "Studio",
    pairingCode: "abcd-efgh",
    pairingVersion: 2,
    pairingExpiresAt: 123,
  });
  const parsed = parseMacRegistrationMessage(message);
  expect(parsed?.macDeviceId).toBe("mac-1");
  expect(parsed?.pairingCode).toBe("ABCDEFGH");
  expect(parsed?.pairingVersion).toBe(2);
  expect(parseMacRegistrationMessage("{\"kind\":\"other\"}")).toBe(null);
  expect(parseMacRegistrationMessage("nope")).toBe(null);
  expect(normalizeMacRegistration({ pairingVersion: -3 }).pairingVersion).toBe(0);
});

interface FakeSocket extends RelaySocketLike {
  writes: string[];
  deliver(text: string): void;
  end(closeCode: number | null): void;
  closed: boolean;
}

function createFakeSocket(): FakeSocket {
  const incoming: Array<string | Uint8Array | null> = [];
  let waiter: ((value: string | Uint8Array | null) => void) | null = null;
  const socket: FakeSocket = {
    writes: [],
    closed: false,
    closeCode: null,
    closeReason: null,
    async write(data: string) {
      socket.writes.push(data);
    },
    read() {
      if (incoming.length) {
        const next = incoming.shift() ?? null;
        return Promise.resolve(next);
      }
      return new Promise((resolve) => {
        waiter = resolve;
      });
    },
    async close() {
      socket.closed = true;
    },
    deliver(text: string) {
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve(text);
      } else {
        incoming.push(text);
      }
    },
    end(code: number | null) {
      (socket as { closeCode: number | null }).closeCode = code;
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve(null);
      } else {
        incoming.push(null);
      }
    },
  };
  return socket;
}

test("relay client pumps messages and flushes queued writes on connect", async () => {
  const socket = createFakeSocket();
  const received: string[] = [];
  const opened: string[] = [];
  const client = createRelayClient({
    relayUrl: "wss://relay.example.com",
    sessionId: "sess-1",
    connector: () => Promise.resolve(socket),
    onMessage: (text) => received.push(text),
    onOpen: () => opened.push("open"),
  });
  client.send("queued");
  await client.opened();
  expect(opened.length).toBe(1);
  expect(socket.writes).toEqual(["queued"]);
  socket.deliver("hello");
  await Promise.resolve();
  expect(received).toEqual(["hello"]);
  client.send("live");
  await Promise.resolve();
  expect(socket.writes).toEqual(["queued", "live"]);
  client.close();
  expect(client.status).toBe("closed");
  expect(socket.closed).toBe(true);
});

test("relay client reconnects with a backoff ladder", async () => {
  const sockets: FakeSocket[] = [];
  const delays: number[] = [];
  const pendingTimers: Array<() => void> = [];
  const reasons: string[] = [];
  const client = createRelayClient({
    relayUrl: "wss://relay.example.com",
    sessionId: "sess-2",
    connector: () => {
      const socket = createFakeSocket();
      sockets.push(socket);
      return Promise.resolve(socket);
    },
    onMessage: () => {},
    onClose: (reason) => reasons.push(reason),
    schedule: (callback, ms) => {
      delays.push(ms);
      pendingTimers.push(callback);
      return pendingTimers.length;
    },
    cancel: () => {},
  });
  await client.opened();
  sockets[0].end(RELAY_CLOSE_CODE.macReplaced);
  await Promise.resolve();
  expect(reasons).toEqual(["mac_replaced"]);
  expect(delays).toEqual([1000]);
  pendingTimers[0]();
  await Promise.resolve();
  await Promise.resolve();
  expect(sockets.length).toBe(2);
  sockets[1].end(1006);
  await Promise.resolve();
  expect(delays).toEqual([1000, 3000]);
  pendingTimers[1]();
  await Promise.resolve();
  await Promise.resolve();
  expect(sockets.length).toBe(3);
  client.close();
});

test("relay client stops on terminal close codes", async () => {
  const socket = createFakeSocket();
  const reasons: string[] = [];
  const client = createRelayClient({
    relayUrl: "wss://relay.example.com",
    sessionId: "sess-3",
    connector: () => Promise.resolve(socket),
    onMessage: () => {},
    onClose: (reason) => reasons.push(reason),
  });
  await client.opened();
  socket.end(RELAY_CLOSE_CODE.sessionUnavailable);
  await Promise.resolve();
  expect(reasons).toEqual(["session_unavailable"]);
  expect(client.status).toBe("closed");
});

test("trusted resolve request is signed over the documented transcript", async () => {
  const { stored } = await generateIdentityKeyPair();
  const identity = await importIdentity(stored, "phone-1");
  const timestamp = 1_700_000_000_000;
  const request = await buildTrustedResolveRequest({
    macDeviceId: "mac-1",
    phoneDeviceId: "phone-1",
    identity,
    timestamp,
    nonce: "nonce-1",
  });
  const transcript = buildTrustedSessionResolveBytes({
    macDeviceId: "mac-1",
    phoneDeviceId: "phone-1",
    phoneIdentityPublicKey: identity.publicKeyB64,
    nonce: "nonce-1",
    timestamp,
  });
  expect(await verifySignature(identity.publicKeyB64, request.signature, transcript)).toBe(true);
  expect(request.signature.length > 0).toBe(true);
  expect(fromBase64(request.signature).length).toBe(64);
  expect(isResolveTimestampFresh(timestamp, timestamp + 60_000)).toBe(true);
  expect(isResolveTimestampFresh(timestamp, timestamp + 120_000)).toBe(false);
});

test("trusted resolve maps relay responses and errors", async () => {
  const { stored } = await generateIdentityKeyPair();
  const identity = await importIdentity(stored, "phone-2");
  const ok = await resolveTrustedSession({
    relayUrl: "wss://relay.example.com",
    macDeviceId: "mac-1",
    phoneDeviceId: "phone-2",
    identity,
    now: 1_700_000_000_000,
    post: (url, payload) => {
      expect(url).toBe("https://relay.example.com/v1/trusted/session/resolve");
      expect((payload as { macDeviceId: string }).macDeviceId).toBe("mac-1");
      expect((payload as { timestamp: number }).timestamp).toBe(1_700_000_000_000);
      return Promise.resolve({
        status: 200,
        body: { ok: true, sessionId: "sess-9", macDeviceId: "mac-1", macIdentityPublicKey: "pk", displayName: "Studio" },
      });
    },
  });
  expect(ok.sessionId).toBe("sess-9");
  expect(ok.displayName).toBe("Studio");

  try {
    await resolveTrustedSession({
      relayUrl: "wss://relay.example.com",
      macDeviceId: "mac-1",
      phoneDeviceId: "phone-2",
      identity,
      now: 1_700_000_000_000,
      post: () => Promise.resolve({ status: 403, body: { error: "phone_not_trusted", message: "nope" } }),
    });
    expect("unreachable").toBe("should throw");
  } catch (error) {
    expect(error instanceof RelayResolveError).toBe(true);
    expect((error as RelayResolveError).status).toBe(403);
    expect((error as RelayResolveError).code).toBe("phone_not_trusted");
  }

  try {
    await resolveTrustedSession({
      relayUrl: "wss://relay.example.com",
      macDeviceId: "mac-1",
      phoneDeviceId: "phone-2",
      identity,
      now: 1_700_000_000_000,
      post: () => Promise.resolve({ status: 200, body: { ok: true } }),
    });
    expect("unreachable").toBe("should throw");
  } catch (error) {
    expect((error as RelayResolveError).code).toBe("invalid_response");
  }
});

test("one in-memory relay serves two Macs in independent sessions", async () => {
  const relay = createMemoryRelay();
  const mac = (sessionId: string) =>
    relay.connector(`wss://relay.test/relay/${sessionId}?role=mac`, { "x-role": "mac" });
  const phone = (sessionId: string) =>
    relay.connector(`wss://relay.test/relay/${sessionId}?role=iphone`, { "x-role": "iphone" });
  const firstMac = await mac("session_a");
  const secondMac = await mac("session_b");
  // Neither Mac socket replaced the other: both are still open.
  expect(firstMac.closeCode).toBe(null);
  expect(secondMac.closeCode).toBe(null);
  const phoneA = await phone("session_a");
  expect(phoneA.closeCode).toBe(null);
  await phoneA.write("hello A");
  await firstMac.read();
  expect(relay.toMac[relay.toMac.length - 1]).toBe("hello A");
  await firstMac.write("reply A");
  await phoneA.read();
  expect(relay.toPhone[relay.toPhone.length - 1]).toBe("reply A");
  // A phone that names a session nobody serves is refused, not routed elsewhere.
  const stranger = await phone("session_missing");
  expect(stranger.closeCode).toBe(4002);
  await phoneA.close();
  await firstMac.close();
  await secondMac.close();
  expect(relay.phoneOnline()).toBe(false);
  expect(relay.macOnline()).toBe(false);
});

test("relaySessionIdOf reads the session from a socket URL", () => {
  expect(relaySessionIdOf("wss://relay.test/relay/abc123?role=mac")).toBe("abc123");
  expect(relaySessionIdOf("wss://relay.test/relay/a%20b")).toBe("a b");
  expect(relaySessionIdOf("wss://relay.test")).toBe("default");
});
