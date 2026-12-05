import { expect, test } from "nsh/test";
import { createMemoryRelay } from "../src/client/memory-relay";
import { createPhoneController, createPhoneProfile } from "../src/ui/phone-controller";
import { createMemoryProfileStore } from "../src/client/profile";
import { createBridgeSession, type BridgeSession } from "../src/bridge/session";
import { generateDeviceIdentity } from "../src/secure/keys";
import { parsePairingPayload } from "../src/secure/protocol";
import type { JsonValue } from "../src/core/json";

interface FakeCodex {
  sent: string[];
  io: {
    send: (text: string) => void;
    onMessage: (handler: (raw: string) => void) => void;
  };
  deliver: (value: unknown) => void;
  lastRequest: () => { id?: string; method?: string; params?: JsonValue };
  requests: () => Array<{ method?: string; params?: JsonValue }>;
}

function fakeCodex(): FakeCodex {
  const sent: string[] = [];
  let handler: ((raw: string) => void) | null = null;
  return {
    io: {
      send: (text: string) => {
        sent.push(text);
        // Answer like a real app-server so callers never wait on a timeout.
        let parsed: { id?: string; method?: string } = {};
        try {
          parsed = JSON.parse(text) as { id?: string; method?: string };
        } catch {
          return;
        }
        if (parsed.id && parsed.method) {
          const id = parsed.id;
          setTimeout(() => {
            if (handler) handler(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
          }, 0);
        }
      },
      onMessage: (next: (raw: string) => void) => {
        handler = next;
      },
    },
    sent,
    deliver: (value: unknown) => {
      if (handler) handler(JSON.stringify(value));
    },
    lastRequest: () => JSON.parse(sent[sent.length - 1] ?? "{}") as { id?: string; method?: string; params?: JsonValue },
    requests: () =>
      sent
        .map((raw) => {
          try {
            return JSON.parse(raw) as { method?: string; params?: JsonValue };
          } catch {
            return {};
          }
        })
        .filter((message) => typeof message.method === "string"),
  };
}

interface Rig {
  bridge: BridgeSession;
  controller: Awaited<ReturnType<typeof createPhoneController>>;
  codex: FakeCodex;
  pairingText: string;
}

async function pairController(): Promise<Rig> {
  const relay = createMemoryRelay();
  const mac = await generateDeviceIdentity("dev_mac_actions");
  const codex = fakeCodex();
  const bridge = createBridgeSession({
    sessionId: "session_actions",
    relayUrl: "wss://relay.test",
    displayName: "Actions Mac",
    identity: mac.identity,
    connector: relay.connector,
    codex: codex.io,
    account: { readStatus: async () => ({ status: "not_logged_in" }) },
  });
  bridge.start();
  const pairingText = bridge.pairingPayloadText();
  const store = createMemoryProfileStore();
  const profile = await createPhoneProfile(store);
  const controller = await createPhoneController({
    profile,
    store,
    connector: relay.connector,
    post: async () => ({ status: 404, body: { message: "no relay http in tests" } }),
  });
  return { bridge, controller, codex, pairingText };
}

async function waitFor(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const started = Date.now();
  while (!(check())) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("a prompt can carry image attachments as turn input parts", async () => {
  const rig = await pairController();
  const pairing = parsePairingPayload(rig.pairingText);
  if (!pairing) throw new Error("no pairing payload");
  const result = await rig.controller.connect(rig.pairingText);
  expect(result.ok).toBe(true);
  await waitFor(() => rig.controller.snapshot().state === "encrypted");

  const turnId = await rig.controller.sendPromptWithImages("thread_img", "What is in this screenshot?", [
    { mimeType: "image/png", dataBase64: "aGVsbG8=", name: "shot.png" },
  ]);
  expect(turnId).toBe(null);
  await rig.bridge.settle();
  const request = rig.codex.lastRequest();
  expect(request.method).toBe("turn/start");
  const params = request.params as { threadId: string; input: Array<{ type: string }> };
  expect(params.threadId).toBe("thread_img");
  expect(params.input.map((part) => part.type)).toEqual(["text", "image"]);
  expect(JSON.stringify(params.input[1])).toContain("shot.png");
  rig.controller.stop();
  rig.bridge.stop();
});

test("prompt answers and approvals reach the Mac as RPC calls", async () => {
  const rig = await pairController();
  await rig.controller.connect(rig.pairingText);
  await waitFor(() => rig.controller.snapshot().state === "encrypted");

  await rig.controller.answerUserInput("thread_ask", "item_1", "Use the staging branch");
  await rig.bridge.settle();
  let request = rig.codex.lastRequest();
  expect(request.method).toBe("tool/requestUserInput");
  expect(JSON.stringify(request.params)).toContain("Use the staging branch");

  await rig.controller.resolveApproval("thread_ask", "review_1", "deny");
  await rig.bridge.settle();
  request = rig.codex.lastRequest();
  expect(request.method).toBe("review/start");
  expect(JSON.stringify(request.params)).toContain("deny");
  rig.controller.stop();
  rig.bridge.stop();
});

test("prompts typed while a turn runs are queued instead of dropped", async () => {
  const rig = await pairController();
  await rig.controller.connect(rig.pairingText);
  await waitFor(() => rig.controller.snapshot().state === "encrypted");

  const model = await rig.controller.threadModel("thread_queue");
  model.applyNotification("item/updated", {
    threadId: "thread_queue",
    turnId: "turn_1",
    item: { id: "msg_1", type: "agentMessage", text: "Working on it" },
  });
  expect(model.isStreaming()).toBe(true);

  const first = await rig.controller.sendPrompt("thread_queue", "Also update the changelog");
  expect(first).toBe(null);
  expect(rig.controller.queuedPrompts("thread_queue")).toEqual(["Also update the changelog"]);
  expect(rig.codex.requests().some((message) => message.method === "turn/start")).toBe(false);
  rig.controller.stop();
  rig.bridge.stop();
});
