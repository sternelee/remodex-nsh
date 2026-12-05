import { expect, test } from "nsh/test";
import { createNativeHttpPost, createNativeRelayConnector, headerLines } from "../src/relay/native-connector";

function fakeSocket(script: string[]) {
  const sent: string[] = [];
  const closes: Array<{ code: number; reason: string }> = [];
  const pollTimeouts: number[] = [];
  let connected = true;
  let open = false;
  return {
    sent,
    closes,
    pollTimeouts,
    socket: {
      connect: (url: string, headers: string[]) => {
        expect(url).toBe("wss://relay.example/relay/session_1?role=iphone");
        expect(headers[0]).toBe("x-role: iphone");
        connected = true;
        open = true;
        return true;
      },
      poll: (timeoutMs: number) => {
        pollTimeouts.push(timeoutMs);
        return script.shift() ?? null;
      },
      send: (text: string) => {
        sent.push(text);
        return true;
      },
      close: (code: number, reason: string) => {
        closes.push({ code, reason });
        open = false;
      },
      isOpen: () => open && connected,
    },
  };
}

test("the native connector writes, reads and closes like the host bindings", async () => {
  const rig = fakeSocket(['{"kind":"serverHello"}']);
  const connector = createNativeRelayConnector({
    openSocket: () => rig.socket,
    sleep: () => Promise.resolve(),
  });
  const socket = await connector("wss://relay.example/relay/session_1?role=iphone", { "x-role": "iphone" });
  expect(await socket.read()).toBe('{"kind":"serverHello"}');
  // A blocking poll would park the JS thread; the connector must ask for a non-blocking read.
  expect(rig.pollTimeouts.every((timeout) => timeout === 0)).toBe(true);
  await socket.write("hello");
  expect(rig.sent[0]).toBe("hello");
  await socket.close(1000, "done");
  expect(rig.closes[0]?.code).toBe(1000);
  expect(socket.closeCode).toBe(1000);
  expect(await socket.read()).toBe(null);
});

test("a socket that cannot connect rejects like a failed relay", async () => {
  const connector = createNativeRelayConnector({
    openSocket: () => ({
      connect: () => false,
      poll: () => null,
      send: () => false,
      close: () => {},
      isOpen: () => false,
    }),
    sleep: () => Promise.resolve(),
  });
  let failed = false;
  try {
    await connector("wss://relay.example/relay/session_1?role=iphone", { "x-role": "iphone" });
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
  expect(headerLines(undefined).length).toBe(0);
});

test("the native HTTP post parses the Rust status/body reply", async () => {
  const post = createNativeHttpPost({
    post: (url, headers, body) =>
      url.endsWith("/v1/trusted/session/resolve")
        ? `200\n{"ok":true,"sessionId":"session_1"}`
        : `403\n{"error":"phone_not_trusted"}`,
  });
  const ok = await post("https://relay.example/v1/trusted/session/resolve", { macDeviceId: "mac_1" });
  expect(ok.status).toBe(200);
  expect(JSON.stringify(ok.body)).toContain("session_1");
  const denied = await post("https://relay.example/v1/pairing/code/resolve", { code: "ABCD1234" });
  expect(denied.status).toBe(403);
});
