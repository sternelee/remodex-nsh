// Controller-level tests for the phone role: pairing, task list, prompts,
// and the persisted trust record.

import { expect, test } from "nsh/test";
import { createBridgeSession } from "../src/bridge/session";
import { createMemoryRelay } from "../src/client/memory-relay";
import { createMemoryProfileStore } from "../src/client/profile";
import type { JsonValue } from "../src/core/json";
import { createPhoneController } from "../src/ui/phone-controller";
import { generateDeviceIdentity } from "../src/secure/keys";

function fakeCodex() {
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
    lastRequest: () => JSON.parse(sent[sent.length - 1]) as { id: string; method: string; params?: JsonValue },
  };
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function rig() {
  const relay = createMemoryRelay();
  const mac = await generateDeviceIdentity("dev_mac_controller");
  const codex = fakeCodex();
  const bridge = createBridgeSession({
    sessionId: "session_controller",
    relayUrl: "wss://relay.test",
    displayName: "Controller Mac",
    identity: mac.identity,
    connector: relay.connector,
    codex: codex.io,
    account: { readStatus: async () => ({ status: "authenticated", email: "dev@example.com" }) },
  });
  bridge.start();
  const store = createMemoryProfileStore();
  const controller = createPhoneController({
    store,
    connector: relay.connector,
    post: async () => ({ status: 404, body: { error: "session_unavailable" } }),
    reconnect: false,
  });
  return { relay, bridge, codex, store, controller };
}

test("pairing a payload stores the trusted Mac and exposes the session", async () => {
  const { bridge, controller, store } = await rig();
  const result = await controller.connect(bridge.pairingPayloadText());
  expect(result.ok).toBe(true);
  expect(controller.snapshot().state).toBe("encrypted");
  expect(controller.snapshot().displayName).toBe("Controller Mac");
  expect(controller.snapshot().sessionId).toBe("session_controller");
  const profile = store.current();
  expect(profile?.trustedMac?.macDeviceId).toBe("dev_mac_controller");
  expect(profile?.trustedMac?.relayUrl).toBe("wss://relay.test");
  expect(profile?.phoneDeviceId.startsWith("dev_")).toBe(true);
  controller.stop();
  bridge.stop();
});

test("a malformed pairing payload is rejected without dropping the connection", async () => {
  const { bridge, controller } = await rig();
  const result = await controller.connect("not a pairing payload");
  expect(result.ok).toBe(false);
  expect(result.message).toBe("That pairing payload could not be read.");
  expect(controller.snapshot().state).toBe("idle");
  controller.stop();
  bridge.stop();
});

test("tasks load through the encrypted channel and prompts return a turn id", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);
  const tasks = controller.listThreads();
  await waitFor(() => codex.sent.length > 0);
  const listRequest = codex.lastRequest();
  expect(listRequest.method).toBe("thread/list");
  codex.deliver({
    jsonrpc: "2.0",
    id: listRequest.id,
    result: { data: [{ id: "thread_a", title: "Ship the phone client", updatedAt: 1_700_000_000 }] },
  });
  const threads = await tasks;
  expect(threads.length).toBe(1);
  expect(threads[0].title).toBe("Ship the phone client");

  const prompt = controller.sendPrompt("thread_a", "Summarize the diff");
  await waitFor(() => codex.lastRequest().method === "turn/start");
  const turnRequest = codex.lastRequest();
  const turnParams = turnRequest.params as { threadId: string; input: Array<{ text: string }> };
  expect(turnParams.threadId).toBe("thread_a");
  expect(turnParams.input[0].text).toBe("Summarize the diff");
  codex.deliver({ jsonrpc: "2.0", id: turnRequest.id, result: { turn: { id: "turn_42" } } });
  expect(await prompt).toBe("turn_42");

  controller.stop();
  bridge.stop();
});

test("disconnect clears the live session but keeps the remembered Mac", async () => {
  const { bridge, controller, store } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);
  controller.disconnect();
  expect(controller.snapshot().state).toBe("idle");
  expect(store.current()?.trustedMac?.displayName).toBe("Controller Mac");
  controller.stop();
  bridge.stop();
});

test("fast mode and plan mode ride on turn/start the way the iPhone app sends them", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  // Warm the channel the same way the task list does, so `turn/start` is accepted.
  const tasks = controller.listThreads();
  await waitFor(() => codex.sent.length > 0);
  codex.deliver({ jsonrpc: "2.0", id: codex.lastRequest().id, result: { data: [] } });
  await tasks;

  // Fast mode alone asks Codex for the priority tier; plan mode needs a model.
  controller.setTurnOptions("thread_a", { serviceTier: "fast" });
  expect(controller.turnOptions("thread_a").serviceTier).toBe("fast");
  const planWithoutModel = controller.setTurnOptions("thread_a", { collaborationMode: "plan" });
  expect(planWithoutModel.model).toBe("");

  controller.setTurnOptions("thread_a", {
    serviceTier: "fast",
    collaborationMode: "plan",
    model: "gpt-5.1-codex",
    effort: "high",
  });

  const prompt = controller.sendPrompt("thread_a", "Plan the migration");
  await waitFor(() => codex.lastRequest().method === "turn/start");
  const turnRequest = codex.lastRequest();
  const params = turnRequest.params as {
    model?: string;
    effort?: string;
    serviceTier?: string;
    collaborationMode?: { mode: string; settings: { model: string; reasoning_effort: string | null } };
  };
  expect(params.model).toBe("gpt-5.1-codex");
  expect(params.effort).toBe("high");
  expect(params.serviceTier).toBe("priority");
  expect(params.collaborationMode?.mode).toBe("plan");
  expect(params.collaborationMode?.settings.model).toBe("gpt-5.1-codex");
  expect(params.collaborationMode?.settings.reasoning_effort).toBe("high");

  codex.deliver({ jsonrpc: "2.0", id: turnRequest.id, result: { turn: { id: "turn_plan" } } });
  expect(await prompt).toBe("turn_plan");

  // Turning both off sends no mode payload; the bridge then stamps the explicit
  // Standard tier (the original bridge's "inherit vs off" repair).
  controller.setTurnOptions("thread_a", { serviceTier: "default", collaborationMode: "default" });
  const beforePlain = codex.sent.length;
  const plain = controller.sendPrompt("thread_a", "Just the diff, please");
  await waitFor(() => codex.sent.length > beforePlain);
  const plainRequest = codex.lastRequest();
  expect(plainRequest.method).toBe("turn/start");
  const plainParams = plainRequest.params as Record<string, unknown>;
  expect(plainParams.serviceTier).toBe("default");
  expect(plainParams.collaborationMode).toBe(undefined);
  codex.deliver({ jsonrpc: "2.0", id: plainRequest.id, result: { turn: { id: "turn_plain" } } });
  expect(await plain).toBe("turn_plain");

  controller.stop();
  bridge.stop();
});
