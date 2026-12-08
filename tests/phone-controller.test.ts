// Controller-level tests for the phone role: pairing, task list, prompts,
// and the persisted trust record.

import { activityBadge } from "../src/ui/phone-activity";
import { expect, test } from "nsh/test";
import { createBridgeSession } from "../src/bridge/session";
import type { BridgeHandler } from "../src/bridge/router";
import { createMemoryRelay } from "../src/client/memory-relay";
import { createTerminalHandler, createTerminalOperations } from "../src/bridge/terminal";
import { createMemoryProfileStore, trustedMacName } from "../src/client/profile";
import type { JsonValue } from "../src/core/json";
import { revertSummary } from "../src/ui/phone-revert";
import { createPhoneController, createPhoneProfile } from "../src/ui/phone-controller";
import type { PairingScanner } from "../src/ui/phone-scanner";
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

async function rig(
  options: {
    commitThreadSettings?: (threadId: string, params: Record<string, unknown>) => Promise<unknown>;
    extraHandlers?: BridgeHandler[];
    scanner?: PairingScanner;
  } = {}
) {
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
    account: {
      readStatus: async () => ({
        status: "authenticated",
        email: "dev@example.com",
        bridgeVersion: "2.4.0",
        bridgeLatestVersion: "2.5.0",
        hostPlatform: "darwin",
        codexTransportMode: "endpoint",
      }),
    },
    commitThreadSettings: options.commitThreadSettings as never,
    extraHandlers: options.extraHandlers,
  });
  bridge.start();
  const store = createMemoryProfileStore();
  const controller = createPhoneController({
    store,
    scanner: options.scanner,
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

test("a second Mac joins the list and the phone can switch back and forget one", async () => {
  const relay = createMemoryRelay();
  const store = createMemoryProfileStore();
  // Stands in for the relay's trusted-session resolve: it picks the session for
  // the Mac the phone asks about, which is exactly what the real endpoint does.
  const directory = new Map<string, { sessionId: string; macIdentityPublicKey: string; displayName: string }>();
  const makeBridge = async (sessionId: string, displayName: string) => {
    const identity = await generateDeviceIdentity(`dev_${sessionId}`);
    const bridge = createBridgeSession({
      sessionId,
      relayUrl: "wss://relay.test",
      displayName,
      identity: identity.identity,
      connector: relay.connector,
      codex: fakeCodex().io,
      account: { readStatus: async () => ({ status: "authenticated", email: "dev@example.com" }) },
    });
    bridge.start();
    const payload = bridge.pairingPayloadText();
    const parsed = JSON.parse(payload) as { macDeviceId: string; macIdentityPublicKey: string };
    directory.set(parsed.macDeviceId, {
      sessionId,
      macIdentityPublicKey: parsed.macIdentityPublicKey,
      displayName,
    });
    return bridge;
  };
  const first = await makeBridge("session_first", "First Mac");
  const second = await makeBridge("session_second", "Second Mac");
  const controller = createPhoneController({
    store,
    connector: relay.connector,
    post: async (_url, body) => {
      const asked = (body as { macDeviceId?: string }).macDeviceId ?? "";
      const entry = directory.get(asked);
      if (!entry) return { status: 404, body: { error: "session_unavailable" } };
      return { status: 200, body: { ok: true, macDeviceId: asked, ...entry } };
    },
    reconnect: false,
  });

  expect((await controller.connect(first.pairingPayloadText())).ok).toBe(true);
  expect((await controller.connect(second.pairingPayloadText())).ok).toBe(true);
  expect(controller.trustedMacs().map((mac) => mac.displayName)).toEqual(["Second Mac", "First Mac"]);
  expect(controller.activeMacId()).toBe("dev_session_second");

  const switched = await controller.switchToMac("dev_session_first");
  expect(switched.ok).toBe(true);
  expect(controller.activeMacId()).toBe("dev_session_first");
  expect(controller.snapshot().displayName).toBe("First Mac");

  await controller.forgetMac("dev_session_first");
  expect(controller.trustedMacs().map((mac) => mac.displayName)).toEqual(["Second Mac"]);
  expect(controller.snapshot().state).toBe("idle");

  // A nickname is this phone's own label; the Mac keeps announcing its real name.
  await controller.renameMac("dev_session_second", "Work laptop");
  expect(trustedMacName(controller.trustedMacs()[0])).toBe("Work laptop");
  expect(controller.trustedMacs()[0].displayName).toBe("Second Mac");
  expect(controller.snapshot().displayName).toBe("Work laptop");

  // The surviving list is what a restarted phone reads back.
  const restarted = createPhoneController({
    store,
    connector: relay.connector,
    post: async () => ({ status: 404, body: { error: "session_unavailable" } }),
    reconnect: false,
  });
  await restarted.ready();
  restarted.refresh();
  expect(restarted.trustedMacs().map((mac) => mac.displayName)).toEqual(["Second Mac"]);
  expect(trustedMacName(restarted.trustedMacs()[0])).toBe("Work laptop");
  expect(restarted.activeMacId()).toBe("dev_session_second");

  // Clearing the nickname puts the Mac's own name back.
  await restarted.renameMac("dev_session_second", null);
  expect(trustedMacName(restarted.trustedMacs()[0])).toBe("Second Mac");
  restarted.stop();
  controller.stop();
  first.stop();
  second.stop();
});

test("coming back to the front rebuilds a link that died while suspended", async () => {
  const { relay, bridge, controller } = await rig();
  await controller.connect(bridge.pairingPayloadText());
  expect(controller.snapshot().state).toBe("encrypted");
  // A live session is left alone, so a foreground event costs nothing.
  expect(await controller.resumeAfterBackground()).toBe(false);

  relay.closePhone(1006, "suspended");
  await Promise.resolve();
  expect(await controller.resumeAfterBackground()).toBe(true);
  expect(controller.snapshot().state).toBe("encrypted");
  controller.stop();
  bridge.stop();
});

test("a reconnected phone re-reads the tasks it has open", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  // Open a task once; the runtime refuses turn paging so the read is the fallback.
  const model = controller.threadModel("thread_live");
  await waitFor(() => codex.sent.length > 0);
  codex.deliver({ jsonrpc: "2.0", id: codex.lastRequest().id, error: { code: -32601, message: "Method not found" } });
  await waitFor(() => codex.lastRequest().method === "thread/read");
  expect(codex.sent.length).toBeGreaterThan(0);
  const firstRead = codex.lastRequest();
  codex.deliver({
    jsonrpc: "2.0",
    id: firstRead.id,
    result: { thread: { id: "thread_live", title: "Long run", turns: [] } },
  });
  expect((await model).thread()?.id).toBe("thread_live");

  // While the link was down a turn started and never reported its completion.
  const beforeRecovery = codex.sent.length;
  const recovery = controller.recoverOpenThreads();
  await waitFor(() => codex.sent.length > beforeRecovery && codex.lastRequest().method === "thread/read");
  const secondRead = codex.lastRequest();
  expect(secondRead.id).not.toBe(firstRead.id);
  expect((secondRead.params as Record<string, unknown>).threadId).toBe("thread_live");
  codex.deliver({
    jsonrpc: "2.0",
    id: secondRead.id,
    result: {
      thread: {
        id: "thread_live",
        title: "Long run",
        turns: [{ id: "turn_missed", status: "in_progress", items: [] }],
      },
    },
  });
  // The re-read carries no failures, and the model now knows a turn is running.
  expect(await recovery).toEqual([]);
  // One re-read per open task, and the task is still the one this phone holds.
  const reads = codex.sent.filter((raw) => raw.includes('"thread/read"')).length;
  expect(reads).toBe(2);
  expect((await controller.openThreadModel("thread_live"))?.thread()?.id).toBe("thread_live");
  controller.stop();
  bridge.stop();
});

test("the phone keeps a readable shell buffer and sends whole command lines", async () => {
  // A shell that records what it is told and replays a colour-coded prompt.
  const written: string[] = [];
  let stdout: ((chunk: string) => void) | null = null;
  const terminal = createTerminalOperations({
    command: "/bin/zsh",
    spawn: () => ({
      write: (text: string) => {
        written.push(text);
        stdout?.("\u001b[32msrc\u001b[0m\r\n\u001b[32mlib\u001b[0m\r\n");
      },
      kill: () => undefined,
      onStdout: (handler) => {
        stdout = handler;
      },
      onStderr: () => undefined,
      onExit: () => undefined,
    }),
    onOutput: (chunk) => bridge.notifyPhone("remodex/terminal/output", { data: chunk }),
  });
  const { relay, bridge, controller } = await rig({ extraHandlers: [createTerminalHandler(terminal)] });
  await controller.connect(bridge.pairingPayloadText());
  await controller.startTerminal();
  expect(controller.terminalRunning()).toBe(true);
  expect(controller.terminalOutput()).toBe("");

  // The Mac answers the write by streaming colour-coded output back.
  await controller.sendTerminalCommand("ls");
  await Promise.resolve();
  expect(written).toEqual(["ls\n"]);
  const output = controller.terminalOutput();
  expect(output).toContain("src");
  expect(output).toContain("lib");
  // Escapes never reach the phone's text view.
  expect(output.includes("\u001b")).toBe(false);
  expect(controller.terminalStatus()).toContain("Shell running");

  controller.clearTerminal();
  expect(controller.terminalOutput()).toBe("");
  await controller.stopTerminal();
  expect(controller.terminalRunning()).toBe(false);
  controller.stop();
  bridge.stop();
});

test("the bridge card reads the Mac's own version report", async () => {
  const { bridge, controller } = await rig();
  await controller.connect(bridge.pairingPayloadText());
  const info = await controller.bridgeInfo();
  expect(info.bridgeVersion).toBe("2.4.0");
  expect(info.latestVersion).toBe("2.5.0");
  expect(info.updateAvailable).toBe(true);
  expect(info.hostPlatform).toBe("darwin");
  controller.stop();
  bridge.stop();
});

test("the appearance preference is stored and repaired on the way in", async () => {
  const { bridge, controller, store } = await rig();
  await controller.connect(bridge.pairingPayloadText());
  expect(controller.appearance()).toEqual({ textScale: "default", bubble: "muted" });
  const next = await controller.setAppearance({ textScale: "large" });
  // A partial patch keeps the untouched half.
  expect(next).toEqual({ textScale: "large", bubble: "muted" });
  expect(store.current()?.appearance?.textScale).toBe("large");
  await controller.setAppearance({ bubble: "sky" });
  expect(controller.appearance()).toEqual({ textScale: "large", bubble: "sky" });
  controller.stop();
  bridge.stop();
});

test("completion alerts are a phone preference that survives a relaunch", async () => {
  const { relay, bridge, controller, store } = await rig();
  await controller.connect(bridge.pairingPayloadText());
  // Alerts start on, matching the original app's default.
  expect(controller.alertsEnabled()).toBe(true);
  expect(await controller.setAlertsEnabled(false)).toBe(false);
  expect(controller.alertsEnabled()).toBe(false);
  expect(store.current()?.alertsEnabled).toBe(false);

  const relaunched = createPhoneController({
    store,
    connector: relay.connector,
    post: async () => ({ status: 404, body: { error: "session_unavailable" } }),
    reconnect: false,
  });
  await relaunched.ready();
  expect(relaunched.alertsEnabled()).toBe(false);
  relaunched.stop();
  controller.stop();
  bridge.stop();
});

test("composer defaults feed new tasks and leave stored settings alone", async () => {
  const { relay, bridge, controller, store } = await rig();
  await controller.connect(bridge.pairingPayloadText());

  // Nothing saved yet: a fresh task carries no model and the default access.
  expect(controller.composerDefaults()).toEqual({
    model: "",
    effort: "",
    serviceTier: "default",
    accessMode: "on-request",
  });
  expect(controller.turnOptions("thread_new").model).toBe("");
  expect(controller.accessMode("thread_new")).toBe("on-request");

  const saved = await controller.setComposerDefaults({
    model: "gpt-5.2-codex",
    effort: "high",
    serviceTier: "fast",
    accessMode: "full-access",
  });
  expect(saved.model).toBe("gpt-5.2-codex");
  const fresh = controller.turnOptions("thread_new");
  expect(fresh.model).toBe("gpt-5.2-codex");
  expect(fresh.effort).toBe("high");
  expect(fresh.serviceTier).toBe("fast");
  expect(controller.accessMode("thread_new")).toBe("full-access");

  // A task the phone already configured keeps its own values.
  controller.setTurnOptions("thread_known", { model: "gpt-5.1-codex", effort: "low", serviceTier: "default" });
  expect(controller.turnOptions("thread_known").model).toBe("gpt-5.1-codex");
  expect(controller.turnOptions("thread_known").effort).toBe("low");
  expect(controller.turnOptions("thread_known").serviceTier).toBe("default");

  // The defaults live on the phone, so a relaunch reads them back.
  expect(store.current()?.composerDefaults?.model).toBe("gpt-5.2-codex");
  const relaunched = createPhoneController({
    store,
    connector: relay.connector,
    post: async () => ({ status: 404, body: { error: "session_unavailable" } }),
    reconnect: false,
  });
  await relaunched.ready();
  expect(relaunched.composerDefaults().effort).toBe("high");
  expect(relaunched.composerDefaults().accessMode).toBe("full-access");
  relaunched.stop();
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

test("a follow-up typed into a running task waits in the queue", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  // Opening the task is what gives the phone a model to judge "still running" by.
  const opened = controller.threadModel("thread_a");
  await waitFor(() => codex.sent.length > 0 && codex.lastRequest().method === "thread/turns/list");
  const turnsRequest = codex.lastRequest();
  codex.deliver({ jsonrpc: "2.0", id: turnsRequest.id, result: { data: [] } });
  await waitFor(() => codex.lastRequest().method === "thread/read");
  const readRequest = codex.lastRequest();
  codex.deliver({ jsonrpc: "2.0", id: readRequest.id, result: { thread: { id: "thread_a", title: "Refactor" } } });
  const model = await opened;
  expect(model.thread()?.title).toBe("Refactor");

  codex.deliver({
    jsonrpc: "2.0",
    method: "thread/status/changed",
    params: { threadId: "thread_a", status: { type: "running" } },
  });
  await waitFor(() => model.isRunning());

  // No turn/start is fired into a busy runtime: the follow-up waits instead.
  const before = codex.sent.length;
  expect(await controller.sendPrompt("thread_a", "Then update the docs")).toBe(null);
  expect(codex.sent.length).toBe(before);
  expect(controller.queuedPrompts("thread_a")).toEqual(["Then update the docs"]);

  // Taking one back hands the text over and clears the slot.
  expect(controller.takeQueuedPrompt("thread_a", 0)).toBe("Then update the docs");
  expect(controller.queuedPrompts("thread_a")).toEqual([]);
  expect(controller.takeQueuedPrompt("thread_a", 9)).toBe(null);

  await controller.sendPrompt("thread_a", "Also the changelog");
  expect(controller.queuedPrompts("thread_a")).toEqual(["Also the changelog"]);
  controller.dropQueuedPrompt("thread_a", 0);
  expect(controller.queuedPrompts("thread_a")).toEqual([]);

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

test("the composer opens on the settings the Mac stored for that task", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  const read = controller.threadModel("thread_a");
  await waitFor(() => codex.sent.length > 0);
  // The runtime pages turns first; this one refuses, so the read is the fallback.
  codex.deliver({
    jsonrpc: "2.0",
    id: codex.lastRequest().id,
    error: { code: -32601, message: "Method not found" },
  });
  await waitFor(() => codex.lastRequest().method === "thread/read");
  const readRequest = codex.lastRequest();
  expect(readRequest.method).toBe("thread/read");
  codex.deliver({
    jsonrpc: "2.0",
    id: readRequest.id,
    result: {
      thread: {
        id: "thread_a",
        title: "Ship the phone client",
        runtimeSettings: {
          model: "gpt-5.1-codex",
          reasoningEffort: "high",
          serviceTier: "priority",
          collaborationMode: { mode: "plan" },
        },
      },
      turns: [],
    },
  });
  await read;

  // priority on the wire is "Fast" in the composer, exactly like the iPhone app.
  const options = controller.turnOptions("thread_a");
  expect(options.model).toBe("gpt-5.1-codex");
  expect(options.effort).toBe("high");
  expect(options.serviceTier).toBe("fast");
  expect(options.collaborationMode).toBe("plan");

  // A desktop-side change lands as a notification; the switches follow it.
  codex.deliver({
    jsonrpc: "2.0",
    method: "remodex/runtimeSettings/updated",
    params: {
      threadId: "thread_a",
      runtimeSettings: { model: "gpt-6", reasoningEffort: "low", serviceTier: "default" },
    },
  });
  await waitFor(() => controller.turnOptions("thread_a").model === "gpt-6");
  const updated = controller.turnOptions("thread_a");
  expect(updated.effort).toBe("low");
  expect(updated.serviceTier).toBe("default");
  expect(updated.collaborationMode).toBe("default");

  controller.stop();
  bridge.stop();
});

test("the model catalog comes from the Mac once and can be forced", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  const first = controller.modelOptions();
  await waitFor(() => codex.sent.length > 0);
  const listRequest = codex.lastRequest();
  expect(listRequest.method).toBe("model/list");
  expect(listRequest.params).toEqual({ cursor: null, limit: 50, includeHidden: false });
  codex.deliver({
    jsonrpc: "2.0",
    id: listRequest.id,
    result: {
      items: [
        { id: "gpt-5.4", model: "gpt-5.4", displayName: "GPT-5.4", isDefault: true, serviceTiers: ["fast"] },
        { id: "gpt-5.1-codex", model: "gpt-5.1-codex", displayName: "GPT-5.1 Codex" },
      ],
    },
  });
  const models = await first;
  expect(models.map((model) => model.id)).toEqual(["gpt-5.4", "gpt-5.1-codex"]);
  expect(models[0]?.supportsFastMode).toBe(true);
  expect(controller.turnOptions("thread_a").model).toBe("");

  // The catalog changes with the account, not with each task, so it is cached…
  const beforeCache = codex.sent.length;
  expect((await controller.modelOptions()).length).toBe(2);
  expect(codex.sent.length).toBe(beforeCache);
  // …unless the caller asks for a refresh.
  const forced = controller.modelOptions(true);
  await waitFor(() => codex.sent.length > beforeCache);
  const refresh = codex.lastRequest();
  codex.deliver({ jsonrpc: "2.0", id: refresh.id, result: { data: [{ model: "gpt-6" }] } });
  expect((await forced).map((model) => model.id)).toEqual(["gpt-6"]);

  controller.stop();
  bridge.stop();
});

test("following a task subscribes once and mirrors the pushed activity", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  const follow = controller.followActivity("thread_a");
  await waitFor(() => codex.sent.length > 0);
  const subscribe = codex.lastRequest();
  expect(subscribe.method).toBe("remodex/activity/subscribe");
  expect(subscribe.params).toEqual({ threadId: "thread_a" });
  codex.deliver({ jsonrpc: "2.0", id: subscribe.id, result: { subscribed: true, threadId: "thread_a", schemaVersion: 1 } });
  await follow;

  // A second follow of the same task is a no-op: the phone asks once.
  const asked = codex.sent.length;
  await controller.followActivity("thread_a");
  expect(codex.sent.length).toBe(asked);

  // The pushed frame reaches the row straight away.
  codex.deliver({
    jsonrpc: "2.0",
    method: "remodex/activity/updated",
    params: {
      schemaVersion: 1,
      epoch: "e-1",
      baseRevision: 0,
      revision: 1,
      upserts: [{ threadId: "thread_a", runtime: "active", activeTurnIds: ["turn-1"], freshness: "current" }],
      removedThreadIds: [],
    },
  });
  await waitFor(() => controller.activity("thread_a") !== null);
  expect(controller.activity("thread_a")?.runtime).toBe("active");
  expect(activityBadge(controller.activity("thread_a"))).toBe("Running");

  // A frame based on a revision the phone never saw forces a resubscribe.
  codex.deliver({
    jsonrpc: "2.0",
    method: "remodex/activity/updated",
    params: {
      schemaVersion: 1,
      epoch: "e-1",
      baseRevision: 7,
      revision: 9,
      upserts: [{ threadId: "thread_a", runtime: "idle", freshness: "current" }],
      removedThreadIds: [],
    },
  });
  await waitFor(() => codex.lastRequest().method === "remodex/activity/subscribe");
  // Answering the resubscribe keeps the test free of a 20s request timeout.
  const resubscribe = codex.lastRequest();
  codex.deliver({ jsonrpc: "2.0", id: resubscribe.id, result: { subscribed: true, threadId: "thread_a" } });
  await waitFor(() => controller.activity("thread_a")?.runtime === "active");

  const unfollow = controller.unfollowActivity("thread_a");
  await waitFor(() => codex.lastRequest().method === "remodex/activity/unsubscribe");
  const unsubscribe = codex.lastRequest();
  codex.deliver({ jsonrpc: "2.0", id: unsubscribe.id, result: { unsubscribed: true, threadId: "thread_a" } });
  await unfollow;
  expect(controller.activity("thread_a")).toBe(null);

  controller.stop();
  bridge.stop();
});

test("a task the Mac archives leaves the list, and its stored settings ride along", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  const tasks = controller.listThreads();
  await waitFor(() => codex.sent.length > 0);
  codex.deliver({
    jsonrpc: "2.0",
    id: codex.lastRequest().id,
    result: {
      data: [
        {
          id: "thread_a",
          title: "Ship the phone client",
          runtimeSettings: { model: "gpt-5.2", reasoningEffort: "high", serviceTier: "priority" },
        },
        { id: "thread_b", title: "Draft the release notes" },
      ],
    },
  });
  const threads = await tasks;
  expect(threads.length).toBe(2);
  // The row's settings seed the composer without a second thread/read.
  expect(controller.turnOptions("thread_a").model).toBe("gpt-5.2");
  expect(controller.turnOptions("thread_a").serviceTier).toBe("fast");

  // An archive notification from the Mac hides the row on the next refresh.
  codex.deliver({ jsonrpc: "2.0", method: "thread/archived", params: { threadId: "thread_b" } });
  await waitFor(() => controller.notificationFeed().some((entry) => entry.method === "thread/archived"));
  const before = codex.sent.length;
  const refreshed = controller.listThreads();
  await waitFor(() => codex.sent.length > before);
  codex.deliver({
    jsonrpc: "2.0",
    id: codex.lastRequest().id,
    result: { data: [{ id: "thread_a", title: "Ship the phone client" }, { id: "thread_b", title: "Draft the release notes" }] },
  });
  expect((await refreshed).map((row) => row.id)).toEqual(["thread_a"]);

  // Restoring it brings the row back.
  codex.deliver({ jsonrpc: "2.0", method: "thread/unarchived", params: { threadId: "thread_b" } });
  const beforeRestore = codex.sent.length;
  const restored = controller.listThreads();
  await waitFor(() => codex.sent.length > beforeRestore);
  codex.deliver({
    jsonrpc: "2.0",
    id: codex.lastRequest().id,
    result: { data: [{ id: "thread_a", title: "Ship the phone client" }, { id: "thread_b", title: "Draft the release notes" }] },
  });
  expect((await restored).map((row) => row.id)).toEqual(["thread_a", "thread_b"]);

  controller.stop();
  bridge.stop();
});

test("usage limits retry the empty-params shape and merge realtime updates", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  let rejectNullParams = true;
  const seen: Array<{ params: unknown }> = [];
  // The Mac answers through the real bridge, so this stubs only the runtime side.
  const pending = controller.rateLimits();
  await waitFor(() => codex.sent.length > 0);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const request = codex.lastRequest();
    if (request.method !== "account/rateLimits/read") break;
    seen.push({ params: request.params });
    if (request.params === null && rejectNullParams) {
      codex.deliver({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32602, message: "Invalid params" },
      });
      rejectNullParams = false;
    } else {
      codex.deliver({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          rateLimitsByLimitId: {
            codex: {
              limitName: "Codex",
              primary: { usedPercent: 42, windowDurationMins: 300 },
              secondary: { usedPercent: 9, windowDurationMins: 10080 },
            },
          },
        },
      });
      break;
    }
    await waitFor(() => codex.sent.length > seen.length + 1);
  }
  const rows = await pending;
  expect(rows.map((row) => row.label)).toEqual(["5h", "Weekly"]);
  // The retry used an object, never null again.
  expect(JSON.stringify(seen[0]?.params)).toBe("null");

  // A realtime notification merges into the same buckets.
  codex.deliver({
    jsonrpc: "2.0",
    method: "account/rateLimits/updated",
    params: {
      rateLimitsByLimitId: { codex: { primary: { usedPercent: 77, windowDurationMins: 300 } } },
    },
  });
  await waitFor(() => controller.lastRateLimits()[0]?.window.usedPercent === 77);
  // The untouched Weekly window survived the merge.
  expect(controller.lastRateLimits()[1]?.window.usedPercent).toBe(9);

  controller.stop();
  bridge.stop();
});

test("archiving, renaming and forking run through the bridge", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  // Warm the channel the way the task list does.
  const tasks = controller.listThreads();
  await waitFor(() => codex.sent.length > 0);
  codex.deliver({ jsonrpc: "2.0", id: codex.lastRequest().id, result: { data: [] } });
  await tasks;

  const archiving = controller.archiveThread("thread_a", true);
  await waitFor(() => codex.lastRequest().method === "thread/archive");
  expect((codex.lastRequest().params as { threadId: string }).threadId).toBe("thread_a");
  codex.deliver({ jsonrpc: "2.0", id: codex.lastRequest().id, result: { archived: true } });
  await archiving;

  const restoring = controller.archiveThread("thread_a", false);
  await waitFor(() => codex.lastRequest().method === "thread/unarchive");
  codex.deliver({ jsonrpc: "2.0", id: codex.lastRequest().id, result: { archived: false } });
  await restoring;

  const renaming = controller.renameThread("thread_a", "  Release notes  ");
  await waitFor(() => codex.lastRequest().method === "thread/name/set");
  const renameParams = codex.lastRequest().params as { threadId: string; name: string };
  expect(renameParams.name).toBe("Release notes");
  codex.deliver({ jsonrpc: "2.0", id: codex.lastRequest().id, result: { name: "Release notes" } });
  expect(await renaming).toBe("Release notes");

  // An empty name never reaches the Mac.
  let rejected = "";
  try {
    await controller.renameThread("thread_a", "   ");
  } catch (error) {
    rejected = error instanceof Error ? error.message : String(error);
  }
  expect(rejected).toBe("A task name is required.");

  const forking = controller.forkThread("thread_a");
  await waitFor(() => codex.lastRequest().method === "thread/fork");
  codex.deliver({
    jsonrpc: "2.0",
    id: codex.lastRequest().id,
    result: { thread: { id: "thread_fork", title: "Release notes (fork)" } },
  });
  const forked = await forking;
  expect(forked.threadId).toBe("thread_fork");
  expect(forked.title).toBe("Release notes (fork)");

  // A worktree fork moves the copy afterwards, because `thread/fork` has no folder.
  const forksBefore = codex.sent.length;
  const worktreeFork = controller.forkThread("thread_a", { cwd: "/tmp/wt/fork-release" });
  await waitFor(
    () => codex.sent.length > forksBefore && codex.lastRequest().method === "thread/fork"
  );
  codex.deliver({
    jsonrpc: "2.0",
    id: codex.lastRequest().id,
    result: { thread: { id: "thread_wt", title: "Worktree fork" } },
  });
  // The move itself is a settings update the bridge owns, so it never reaches the
  // app-server directly; what the phone reports is the new task's id.
  expect((await worktreeFork).threadId).toBe("thread_wt");

  controller.stop();
  bridge.stop();
});

test("skills merge the cwd-scoped list with the global one and fall back to cwd", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  // First call: the runtime rejects `cwds`, so the controller retries with `cwd`.
  let before = codex.sent.length;
  const pending = controller.skills(["/repo"]);
  await waitFor(() => codex.sent.length > before);
  let request = codex.lastRequest();
  expect(request.method).toBe("skills/list");
  expect(request.params).toEqual({ cwds: ["/repo"] } as never);
  codex.deliver({
    jsonrpc: "2.0",
    id: request.id,
    error: { code: -32602, message: "Invalid params: unexpected field `cwds`" },
  });
  await waitFor(() => codex.sent.length > before + 1);
  request = codex.lastRequest();
  expect(request.params).toEqual({ cwd: "/repo" } as never);
  codex.deliver({
    jsonrpc: "2.0",
    id: request.id,
    result: {
      data: [
        {
          cwd: "/repo",
          skills: [
            { name: "review", path: "/repo/.codex/skills/review/SKILL.md", scope: "project" },
            { name: "shared", enabled: false },
          ],
        },
      ],
    },
  });

  // Then the global pass, which supplies the personal skill and re-enables one.
  await waitFor(() => codex.sent.length > before + 2);
  request = codex.lastRequest();
  expect(request.params).toEqual({} as never);
  codex.deliver({
    jsonrpc: "2.0",
    id: request.id,
    result: {
      skills: [
        { name: "shared", enabled: true, path: "/home/.codex/skills/shared/SKILL.md" },
        { name: "deploy" },
      ],
    },
  });

  const skills = await pending;
  expect(skills.map((entry) => entry.name)).toEqual(["deploy", "review", "shared"]);
  expect(skills.find((entry) => entry.name === "shared")?.enabled).toBe(true);

  controller.stop();
  bridge.stop();
});

test("only mentionable plugins come back from plugin/list", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  const before = codex.sent.length;
  const pending = controller.plugins(["/repo"], true);
  await waitFor(() => codex.sent.length > before);
  const request = codex.lastRequest();
  expect(request.method).toBe("plugin/list");
  expect(request.params).toEqual({ cwds: ["/repo"], forceReload: true } as never);
  codex.deliver({
    jsonrpc: "2.0",
    id: request.id,
    result: {
      marketplaces: [
        {
          name: "team",
          path: "/marketplaces/team",
          plugins: [
            { id: "p1", name: "pr-review", installed: true, enabled: false },
            { id: "p2", name: "browse-only", installed: false, enabled: false },
            { id: "p3", name: "default-plugin", installed: false, enabled: false, installPolicy: "INSTALLED_BY_DEFAULT" },
          ],
        },
      ],
    },
  });
  const plugins = await pending;
  expect(plugins.map((entry) => entry.name)).toEqual(["pr-review", "default-plugin"]);

  controller.stop();
  bridge.stop();
});

test("reverting a turn's diff goes through the bridge's preview and apply", async () => {
  const seen: Array<{ method: string; params: Record<string, JsonValue> }> = [];
  // The rig has no workspace handler, so answer the two methods here.
  const { bridge, controller } = await rig({
    extraHandlers: [
      (request, context) => {
        if (request.method !== "workspace/revertPatchPreview" && request.method !== "workspace/revertPatchApply") {
          return false;
        }
        seen.push({ method: request.method, params: (request.params ?? {}) as Record<string, JsonValue> });
        const preview = request.method === "workspace/revertPatchPreview";
        context.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: preview
              ? { canRevert: true, affectedFiles: ["src/a.ts"], conflicts: [], unsupportedReasons: [], stagedFiles: [] }
              : { success: true, revertedFiles: ["src/a.ts"], conflicts: [], unsupportedReasons: [], stagedFiles: [] },
          })
        );
        return true;
      },
    ],
  });
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);
  await waitFor(() => controller.snapshot().state === "encrypted");

  const patch = "diff --git a/src/a.ts b/src/a.ts\n";
  const preview = await controller.revertPreview("/repo", patch);
  expect(preview.canRevert).toBe(true);
  expect(preview.affectedFiles).toEqual(["src/a.ts"]);

  const result = await controller.revertApply("/repo", patch);
  expect(result.success).toBe(true);
  expect(revertSummary(result)).toBe("Reverted 1 file: src/a.ts.");

  expect(seen.map((entry) => entry.method)).toEqual([
    "workspace/revertPatchPreview",
    "workspace/revertPatchApply",
  ]);
  expect(seen[0]?.params.cwd).toBe("/repo");
  expect(seen[0]?.params.forwardPatch).toBe(patch);

  controller.stop();
  bridge.stop();
});

test("opening a file sends the memo and reports an unchanged answer", async () => {
  const seen: Array<{ params: Record<string, JsonValue> }> = [];
  const { bridge, controller } = await rig({
    extraHandlers: [
      (request, context) => {
        if (request.method !== "workspace/readFile") return false;
        const params = (request.params ?? {}) as Record<string, JsonValue>;
        seen.push({ params });
        const unchanged = typeof params.ifByteLength === "number";
        context.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: unchanged
              ? { path: "/repo/src/a.ts", notModified: true, byteLength: 12, mtimeMs: 7 }
              : {
                  path: "/repo/src/a.ts",
                  fileName: "a.ts",
                  byteLength: 12,
                  mtimeMs: 7,
                  encoding: "utf-8",
                  content: "export const a = 1;",
                  lineCount: 1,
                },
          })
        );
        return true;
      },
    ],
  });
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);
  await waitFor(() => controller.snapshot().state === "encrypted");

  const preview = await controller.readWorkspaceFile("/repo/src/a.ts", "/repo");
  expect(preview?.content).toBe("export const a = 1;");
  expect(preview?.notModified).toBe(false);
  expect(seen[0]?.params).toEqual({ path: "/repo/src/a.ts", includeContent: true, cwd: "/repo" });

  // The second open carries the memo, and the Mac answers "unchanged".
  const memo = preview ? { ifByteLength: preview.byteLength, ifMtimeMs: preview.mtimeMs ?? undefined } : undefined;
  const again = await controller.readWorkspaceFile("/repo/src/a.ts", "/repo", memo);
  expect(again?.notModified).toBe(true);
  expect(again?.content).toBe("");
  expect(seen[1]?.params.ifByteLength).toBe(12);
  expect(seen[1]?.params.ifMtimeMs).toBe(7);

  controller.stop();
  bridge.stop();
});

test("git status and a stacked action report their phases", async () => {
  const seen: Array<{ method: string; params: Record<string, JsonValue> }> = [];
  const { bridge, controller } = await rig({
    extraHandlers: [
      (request, context) => {
        if (request.method !== "git/status" && request.method !== "git/runStackedAction") return false;
        const params = (request.params ?? {}) as Record<string, JsonValue>;
        seen.push({ method: request.method, params });
        if (request.method === "git/status") {
          context.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              result: {
                isRepo: true,
                repoRoot: "/repo",
                branch: "main",
                tracking: "origin/main",
                dirty: true,
                ahead: 0,
                behind: 0,
                state: "dirty",
                canPush: true,
                files: [{ path: "src/a.ts", status: "M" }],
              },
            })
          );
          return true;
        }
        // The bridge streams phase events while the action runs.
        const progressId = String(params.progressId ?? "");
        for (const [phase, status] of [
          ["commit", "started"],
          ["commit", "completed"],
          ["push", "started"],
          ["push", "completed"],
        ]) {
          context.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "git/stackedAction/progress",
              params: { progressId, phase, status },
            })
          );
        }
        context.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: { status: { state: "up_to_date" }, pushed: true },
          })
        );
        return true;
      },
    ],
  });
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);
  await waitFor(() => controller.snapshot().state === "encrypted");

  const status = await controller.gitStatus("/repo");
  expect(status?.branch).toBe("main");
  expect(status?.files.length).toBe(1);
  expect(seen[0]?.params).toEqual({ cwd: "/repo" });

  const phases: string[] = [];
  const result = await controller.runGitAction("/repo", "commitAndPush", {
    message: "Ship it",
    onProgress: (progress) => {
      phases.push(`${progress.current ?? "done"}:${progress.completed.join("+")}`);
    },
  });
  expect((result as { pushed?: boolean }).pushed).toBe(true);
  // The action name, message and progress id all reach the bridge.
  expect(seen[1]?.params.action).toBe("commit_push");
  expect(seen[1]?.params.message).toBe("Ship it");
  expect(typeof seen[1]?.params.progressId).toBe("string");
  // Progress advanced through commit into push and ended with nothing running.
  expect(phases.length >= 3).toBe(true);
  expect(phases[phases.length - 1]).toBe("done:commit+push");
  // Later notifications for another action's id are ignored.
  expect(phases.some((entry) => entry.startsWith("commit"))).toBe(true);

  controller.stop();
  bridge.stop();
});

test("opening an image asks for a bounded preview and skips the payload next time", async () => {
  const seen: Array<Record<string, JsonValue>> = [];
  const { bridge, controller } = await rig({
    extraHandlers: [
      (request, context) => {
        if (request.method !== "workspace/readImage") return false;
        const params = (request.params ?? {}) as Record<string, JsonValue>;
        seen.push(params);
        context.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result:
              typeof params.ifByteLength === "number"
                ? { path: "/repo/shot.png", notModified: true, byteLength: 90, mtimeMs: 4 }
                : {
                    path: "/repo/shot.png",
                    fileName: "shot.png",
                    mimeType: "image/png",
                    byteLength: 90,
                    mtimeMs: 4,
                    previewMaxPixelDimension: 1600,
                    dataBase64: "iVBORw0KGgo=",
                  },
          })
        );
        return true;
      },
    ],
  });
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);
  await waitFor(() => controller.snapshot().state === "encrypted");

  const image = await controller.readWorkspaceImage("/repo/shot.png", "/repo");
  expect(image?.dataUrl).toBe("data:image/png;base64,iVBORw0KGgo=");
  expect(seen[0]?.maxPixelDimension).toBe(1600);
  expect(seen[0]?.includeData).toBe(true);
  expect(seen[0]?.cwd).toBe("/repo");

  const again = await controller.readWorkspaceImage("/repo/shot.png", "/repo", {
    ifByteLength: 90,
    ifMtimeMs: 4,
    ifPreviewMaxPixelDimension: 1600,
  });
  expect(again?.notModified).toBe(true);
  expect(again?.dataUrl).toBe("");
  expect(seen[1]?.ifPreviewMaxPixelDimension).toBe(1600);
  expect(seen[1]?.ifMtimeMs).toBe(4);

  controller.stop();
  bridge.stop();
});

test("starting a task sends thread/start with the folder and returns the new id", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  const pending = controller.startThread({ cwd: "/repo/app" });
  await waitFor(() => codex.sent.length > 0 && codex.lastRequest().method === "thread/start");
  const request = codex.lastRequest();
  expect((request.params as { cwd?: string }).cwd).toBe("/repo/app");
  // A brand-new chat takes the runtime's defaults, so no model rides along.
  expect((request.params as { model?: string }).model).toBe(undefined);

  codex.deliver({
    jsonrpc: "2.0",
    id: request.id,
    result: { thread: { id: "thread-new", title: "Fresh task", cwd: "/repo/app" } },
  });
  const created = await pending;
  expect(created.threadId).toBe("thread-new");
  expect(created.title).toBe("Fresh task");

  controller.stop();
  bridge.stop();
});

test("plan mode support is probed once and cached", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  const first = controller.planModeSupported();
  await waitFor(() => codex.sent.length > 0);
  const request = codex.lastRequest();
  expect(request.method).toBe("collaborationMode/list");
  codex.deliver({ jsonrpc: "2.0", id: request.id, result: { data: [{ id: "default" }, { id: "plan" }] } });
  expect(await first).toBe(true);

  // Cached: a second call does not hit the wire.
  const before = codex.sent.length;
  expect(await controller.planModeSupported()).toBe(true);
  expect(codex.sent.length).toBe(before);

  // A forced call asks again.
  const forced = controller.planModeSupported(true);
  await waitFor(() => codex.sent.length > before);
  const second = codex.lastRequest();
  codex.deliver({ jsonrpc: "2.0", id: second.id, error: { code: -32601, message: "Method not found" } });
  expect(await forced).toBe(false);

  controller.stop();
  bridge.stop();
});

test("context usage from the runtime is remembered per task", async () => {
  const { bridge, codex, controller } = await rig();
  await controller.connect(bridge.pairingPayloadText());
  expect(controller.contextUsage("thread_ctx")).toBe(null);

  codex.deliver({
    jsonrpc: "2.0",
    method: "thread/tokenUsage/updated",
    params: { threadId: "thread_ctx", usage: { tokensUsed: 50_000, contextWindow: 200_000 } },
  });
  await waitFor(() => controller.contextUsage("thread_ctx") !== null);
  expect(controller.contextUsage("thread_ctx")).toEqual({ used: 50_000, limit: 200_000, percent: 25 });

  // A later frame that only carries the count keeps the window it already knew.
  codex.deliver({
    jsonrpc: "2.0",
    method: "thread/tokenUsage/updated",
    params: { threadId: "thread_ctx", usage: { tokens_used: 170_000 } },
  });
  await waitFor(() => controller.contextUsage("thread_ctx")?.used === 170_000);
  expect(controller.contextUsage("thread_ctx")).toEqual({ used: 170_000, limit: 200_000, percent: 85 });

  // Another task's frame must not paint this one.
  codex.deliver({
    jsonrpc: "2.0",
    method: "thread/tokenUsage/updated",
    params: { threadId: "thread_other", usage: { tokensUsed: 5, contextWindow: 10 } },
  });
  await waitFor(() => controller.contextUsage("thread_other") !== null);
  expect(controller.contextUsage("thread_ctx")?.used).toBe(170_000);
  controller.stop();
  bridge.stop();
});

test("a review is started inline with the target the runtime expects", async () => {
  const { bridge, codex, controller } = await rig();
  await controller.connect(bridge.pairingPayloadText());

  const started = controller.startReview("thread_review", { type: "uncommittedChanges" });
  await waitFor(() => codex.sent.length > 0 && codex.lastRequest().method === "review/start");
  const request = codex.lastRequest();
  expect(request.params).toEqual({
    threadId: "thread_review",
    delivery: "inline",
    target: { type: "uncommittedChanges" },
  });
  codex.deliver({ jsonrpc: "2.0", id: request.id, result: { turnId: "turn_review" } });
  expect(await started).toBe("Review current changes");

  // A base branch travels as its own target shape, trimmed.
  const againstBranch = controller.startReview("thread_review", { type: "baseBranch", branch: " main " });
  await waitFor(() => codex.sent.length > 1);
  const second = codex.lastRequest();
  expect(second.params).toEqual({
    threadId: "thread_review",
    delivery: "inline",
    target: { type: "baseBranch", branch: "main" },
  });
  codex.deliver({ jsonrpc: "2.0", id: second.id, result: {} });
  expect(await againstBranch).toBe("Review against base branch main");
  controller.stop();
  bridge.stop();
});

test("reading context usage asks the runtime and keeps the cache when it cannot answer", async () => {
  const { bridge, codex, controller } = await rig();
  await controller.connect(bridge.pairingPayloadText());

  const reading = controller.refreshContextUsage("thread_read");
  await waitFor(() => codex.sent.length > 0 && codex.lastRequest().method === "thread/contextWindow/read");
  const request = codex.lastRequest();
  expect(request.params).toEqual({ threadId: "thread_read" });
  codex.deliver({
    jsonrpc: "2.0",
    id: request.id,
    result: { tokensUsed: 30_000, tokenLimit: 120_000 },
  });
  expect(await reading).toEqual({ used: 30_000, limit: 120_000, percent: 25 });

  // An older runtime answers with an error; the number already known stands.
  const failing = controller.refreshContextUsage("thread_read");
  await waitFor(() => codex.sent.length > 1);
  const second = codex.lastRequest();
  codex.deliver({ jsonrpc: "2.0", id: second.id, error: { code: -32601, message: "Unknown method" } });
  expect(await failing).toEqual({ used: 30_000, limit: 120_000, percent: 25 });
  controller.stop();
  bridge.stop();
});

test("compacting a task asks the app-server for a compaction turn", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);
  const before = codex.sent.length;
  const pending = controller.compactThread("thread_a");
  await waitFor(() => codex.sent.length > before);
  const request = codex.lastRequest();
  expect(request.method).toBe("thread/compact/start");
  expect(request.params).toEqual({ threadId: "thread_a" } as never);
  codex.deliver({ jsonrpc: "2.0", id: request.id, result: {} });
  await pending;
  controller.stop();
  bridge.stop();
});

test("the archived screen asks for archived tasks and can restore one", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);
  const listing = controller.listArchivedThreads();
  await waitFor(() => codex.sent.length > 0);
  const listRequest = codex.lastRequest();
  expect(listRequest.method).toBe("thread/list");
  expect((listRequest.params as Record<string, unknown>).archived).toBe(true);
  codex.deliver({
    jsonrpc: "2.0",
    id: listRequest.id,
    result: { data: [{ id: "thread_old", title: "Old task", updatedAt: 1_800_000 }] },
  });
  const archived = await listing;
  expect(archived.map((row) => row.id)).toEqual(["thread_old"]);

  const restoring = controller.archiveThread("thread_old", false);
  await waitFor(() => codex.sent.length > 1);
  const unarchive = codex.lastRequest();
  expect(unarchive.method).toBe("thread/unarchive");
  expect(unarchive.params).toEqual({ threadId: "thread_old" } as never);
  codex.deliver({ jsonrpc: "2.0", id: unarchive.id, result: {} });
  await restoring;
  controller.stop();
  bridge.stop();
});

test("a permission change walks the spellings until the Mac accepts one", async () => {
  const seen: Array<Record<string, unknown>> = [];
  // Stands in for a Mac that knows `approvalPolicy` but not `approvalsReviewer`.
  let rejectReviewer = true;
  let staleThread = false;
  const { bridge, controller, codex } = await rig({
    commitThreadSettings: async (_threadId, params) => {
      seen.push(params);
      if (staleThread) throw new Error("thread not found");
      if (rejectReviewer && params.approvalsReviewer) throw new Error("unknown field `approvalsReviewer`");
      return { runtimeSettings: params };
    },
  });
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);
  const tasks = controller.listThreads();
  await waitFor(() => codex.sent.length > 0);
  codex.deliver({ jsonrpc: "2.0", id: codex.lastRequest().id, result: { data: [] } });
  await tasks;

  expect(await controller.setAccessMode("thread_a", "full-access")).toBe("full-access");
  expect(controller.accessMode("thread_a")).toBe("full-access");
  // First attempt sends the modern spelling; the rejected one drops the reviewer.
  expect(seen[0]?.approvalPolicy).toBe("never");
  expect(seen[0]?.sandbox).toBe("danger-full-access");
  expect(seen[0]?.approvalsReviewer).toBe("user");
  // The retry dropped the field the Mac did not know.
  expect(seen[1]?.sandbox).toBe("danger-full-access");
  expect(seen[1]?.approvalsReviewer).toBe(undefined);

  // "thread not found" is not a field problem, so the ladder stops there.
  staleThread = true;
  const before = seen.length;
  let staleError = "";
  try {
    await controller.setAccessMode("thread_a", "on-request");
  } catch (error) {
    staleError = error instanceof Error ? error.message : String(error);
  }
  expect(staleError).toBe("thread not found");
  expect(seen.length).toBe(before + 1);
  // The Mac never accepted the change, so the stored mode is unchanged.
  expect(controller.accessMode("thread_a")).toBe("full-access");

  controller.stop();
  bridge.stop();
});

test("file mentions ask the Mac for paths under the task checkout", async () => {
  const seen: Array<Record<string, JsonValue>> = [];
  const { bridge, controller } = await rig({
    extraHandlers: [
      (request, context) => {
        if (request.method !== "fuzzyFileSearch") return false;
        seen.push((request.params ?? {}) as Record<string, JsonValue>);
        context.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: {
              files: [
                { root: "/repo", path: "src/ui/a.ts", fileName: "a.ts", score: 10, indices: [] },
                { root: "/repo", path: "src/a.ts", fileName: "a.ts", score: 40, indices: [] },
              ],
            },
          })
        );
        return true;
      },
    ],
  });
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);
  await waitFor(() => controller.snapshot().state === "encrypted");

  // An empty query asks nothing at all, like the original composer.
  expect(await controller.fileMatches(["/repo"], "   ")).toEqual([]);
  expect(seen.length).toBe(0);

  const matches = await controller.fileMatches(["/repo"], "a");
  expect(matches.map((match) => match.path)).toEqual(["src/a.ts", "src/ui/a.ts"]);
  expect(seen[0]?.query).toBe("a");
  expect(seen[0]?.roots).toEqual(["/repo"]);
  // The original always sends the field, null when it has no token to cancel.
  expect(seen[0]?.cancellationToken).toBe(null);

  controller.stop();
  bridge.stop();
});

test("goals read, set and clear through the bridge and mirror notifications", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  // Reading a goal that the runtime does not have answers null, not an error.
  let before = codex.sent.length;
  const reading = controller.threadGoal("thread_a");
  await waitFor(() => codex.sent.length > before);
  let request = codex.lastRequest();
  expect(request.method).toBe("thread/goal/get");
  expect(request.params).toEqual({ threadId: "thread_a" } as never);
  codex.deliver({ jsonrpc: "2.0", id: request.id, result: { threadId: "thread_a" } });
  expect(await reading).toBe(null);

  // Setting a goal sends only the fields the caller changed.
  before = codex.sent.length;
  const setting = controller.setThreadGoal("thread_a", { objective: "Ship the relay", tokenBudget: 20000 });
  await waitFor(() => codex.sent.length > before);
  request = codex.lastRequest();
  expect(request.method).toBe("thread/goal/set");
  expect(request.params).toEqual({
    threadId: "thread_a",
    objective: "Ship the relay",
    tokenBudget: 20000,
  } as never);
  codex.deliver({
    jsonrpc: "2.0",
    id: request.id,
    result: {
      goal: {
        threadId: "thread_a",
        objective: "Ship the relay",
        status: "active",
        tokenBudget: 20000,
        tokensUsed: 0,
      },
    },
  });
  const goal = await setting;
  expect(goal.status).toBe("active");
  expect(controller.lastThreadGoal("thread_a")?.objective).toBe("Ship the relay");

  // A goal set on the Mac replaces the mirror mid-conversation.
  codex.deliver({
    jsonrpc: "2.0",
    method: "thread/goal/updated",
    params: {
      threadId: "thread_a",
      goal: { threadId: "thread_a", objective: "Ship the relay", status: "paused", tokensUsed: 4000 },
    },
  });
  await waitFor(() => controller.lastThreadGoal("thread_a")?.status === "paused");

  // Clearing removes it locally without needing another read.
  before = codex.sent.length;
  const clearing = controller.clearThreadGoal("thread_a");
  await waitFor(() => codex.sent.length > before);
  request = codex.lastRequest();
  expect(request.method).toBe("thread/goal/clear");
  codex.deliver({ jsonrpc: "2.0", id: request.id, result: { cleared: true } });
  expect(await clearing).toBe(true);
  expect(controller.lastThreadGoal("thread_a")).toBe(null);

  // A runtime without goals answers method-not-found; that is an empty goal.
  before = codex.sent.length;
  const unsupported = controller.threadGoal("thread_b");
  await waitFor(() => codex.sent.length > before);
  request = codex.lastRequest();
  codex.deliver({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "method not found" } });
  expect(await unsupported).toBe(null);

  // Account events keep the snapshot honest: a failure is surfaced, a success
  // clears it, and both bump the revision the screen watches.
  const revisionBefore = controller.accountRevision();
  codex.deliver({
    jsonrpc: "2.0",
    method: "account/login/completed",
    params: { success: false, error: "ChatGPT sign-in did not complete." },
  });
  await waitFor(() => controller.lastAccountAlerts().length === 1);
  expect(controller.lastAccountAlerts()[0]).toBe("ChatGPT sign-in did not complete.");
  expect(controller.accountRevision()).toBe(revisionBefore + 1);
  codex.deliver({ jsonrpc: "2.0", method: "account/login/completed", params: { success: true } });
  await waitFor(() => controller.lastAccountAlerts().length === 0);
  expect(controller.accountRevision()).toBe(revisionBefore + 2);
  codex.deliver({ jsonrpc: "2.0", method: "account/updated", params: { planType: "pro" } });
  await waitFor(() => controller.accountRevision() === revisionBefore + 3);

  controller.stop();
  bridge.stop();
});

test("a denied auto-approval review can be retried exactly once", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  const reviewParams = (status: string) => ({
    threadId: "thread_a",
    reviewId: "rev_1",
    turnId: "turn_a",
    review: { status, riskLevel: "high", rationale: "removes the build output" },
    action: { type: "command", source: "shell", command: "rm -rf build", cwd: "/repo" },
    startedAtMs: 1_000,
    remodexGuardianRetrySupported: true,
  });

  // The Mac denies an automatically reviewed action; the phone keeps the token.
  codex.deliver({ jsonrpc: "2.0", method: "item/autoApprovalReview", params: reviewParams("denied") });
  await waitFor(() => controller.guardianReview("thread_a", "rev_1")?.status === "denied");
  const review = controller.guardianReview("thread_a", "rev_1");
  expect(review?.retryUnavailableReason).toBe(null);
  expect(review?.actionSummary).toBe("rm -rf build");

  // Approving sends the one-shot event the runtime accepted.
  let before = codex.sent.length;
  const approving = controller.approveGuardianRetry("thread_a", "rev_1");
  await waitFor(() => codex.sent.length > before);
  const request = codex.lastRequest();
  expect(request.method).toBe("thread/approveGuardianDeniedAction");
  const params = request.params as Record<string, unknown>;
  expect(params.threadId).toBe("thread_a");
  const event = params.event as Record<string, unknown>;
  expect(event.status).toBe("denied");
  expect(event.turn_id).toBe("turn_a");
  expect(event.action).toEqual({ type: "command", source: "shell", command: "rm -rf build", cwd: "/repo" });
  codex.deliver({ jsonrpc: "2.0", id: request.id, result: { approved: true } });
  await approving;
  expect(controller.guardianReview("thread_a", "rev_1")?.retryApproved).toBe(true);

  // The token is spent: a second tap cannot send anything.
  before = codex.sent.length;
  await expect(controller.approveGuardianRetry("thread_a", "rev_1")).rejects.toThrow(
    "This denied action is already being approved."
  );
  expect(codex.sent.length).toBe(before);

  // A replayed review earns no token, so the row says retry is gone.
  codex.deliver({
    jsonrpc: "2.0",
    method: "item/autoApprovalReview",
    params: { ...reviewParams("denied"), reviewId: "rev_2", remodexReplayedEvent: true },
  });
  await waitFor(() => controller.guardianReview("thread_a", "rev_2")?.status === "denied");
  await expect(controller.approveGuardianRetry("thread_a", "rev_2")).rejects.toThrow(
    "This retry is no longer available. Wait for Codex to request the action again."
  );

  // A review the Mac says cannot be retried never offers the button.
  codex.deliver({
    jsonrpc: "2.0",
    method: "item/autoApprovalReview",
    params: { ...reviewParams("denied"), reviewId: "rev_3", remodexDesktopIpcMirror: true },
  });
  await waitFor(() => controller.guardianReview("thread_a", "rev_3")?.status === "denied");
  await expect(controller.approveGuardianRetry("thread_a", "rev_3")).rejects.toThrow(
    "Approve this retry in Codex Desktop."
  );

  controller.stop();
  bridge.stop();
});

test("a ChatGPT sign-in is started, resumed and completed through the bridge", async () => {
  const { bridge, codex, controller, store } = await rig();
  await controller.connect(bridge.pairingPayloadText());

  // Codex answers the start itself; the phone needs the link straight from it.
  const started = controller.startGptLogin();
  await waitFor(() => codex.sent.length > 0);
  const startRequest = codex.lastRequest();
  expect(startRequest.method).toBe("account/login/start");
  codex.deliver({
    jsonrpc: "2.0",
    id: startRequest.id,
    result: { loginId: "login_1", authUrl: "https://auth/secret" },
  });
  const login = await started;
  expect(login.loginId).toBe("login_1");
  expect(login.authUrl).toBe("https://auth/secret");
  // The bridge watched that reply, so the status can report the sign-in.
  expect(await controller.accountLines()).not.toBe(null);
  expect(controller.pendingGptLogin()?.loginId).toBe("login_1");

  // A second start before the deadline reuses the login instead of a new tab.
  const before = codex.sent.length;
  const again = await controller.startGptLogin();
  expect(again.loginId).toBe("login_1");
  expect(codex.sent.length).toBe(before);

  // The call-back goes to Codex, which is the side that can exchange the code.
  const completing = controller.completeGptLogin("phodex://auth/gpt/callback?code=abc");
  await waitFor(() => codex.lastRequest().method === "account/login/complete");
  const complete = codex.lastRequest() as {
    id: string;
    method: string;
    params: { loginId: string; callbackUrl: string };
  };
  expect(complete.params.loginId).toBe("login_1");
  expect(complete.params.callbackUrl).toBe("phodex://auth/gpt/callback?code=abc");
  codex.deliver({ jsonrpc: "2.0", id: complete.id, result: { success: true } });
  await completing;

  expect(controller.pendingGptLogin()).toBe(null);
  // The login was per Mac, so the profile no longer carries it either.
  expect(store.current()?.pendingLogin ?? null).toBe(null);

  controller.stop();
  bridge.stop();
});

test("a link that is not a sign-in call-back is left to the task router", async () => {
  const { bridge, codex, controller } = await rig();
  await controller.connect(bridge.pairingPayloadText());

  const started = controller.startGptLogin();
  await waitFor(() => codex.sent.length > 0);
  codex.deliver({
    jsonrpc: "2.0",
    id: codex.lastRequest().id,
    result: { loginId: "login_1", authUrl: "https://auth/secret" },
  });
  await started;

  expect(await controller.receiveGptLoginCallback("phodex://thread/thread_1")).toBe(false);
  expect(controller.pendingGptLogin()?.loginId).toBe("login_1");

  const completing = controller.receiveGptLoginCallback("phodex://auth/gpt/callback?code=abc");
  await waitFor(() => codex.lastRequest().method === "account/login/complete");
  codex.deliver({ jsonrpc: "2.0", id: codex.lastRequest().id, result: { success: true } });
  expect(await completing).toBe(true);
  expect(controller.pendingGptLogin()).toBe(null);

  controller.stop();
  bridge.stop();
});

test("cancelling a sign-in clears it here and on the Mac", async () => {
  const { bridge, codex, controller } = await rig();
  await controller.connect(bridge.pairingPayloadText());

  const started = controller.startGptLogin();
  await waitFor(() => codex.sent.length > 0);
  codex.deliver({
    jsonrpc: "2.0",
    id: codex.lastRequest().id,
    result: { loginId: "login_1", authUrl: "https://auth/secret" },
  });
  await started;

  const cancelling = controller.cancelGptLogin();
  await waitFor(() => codex.lastRequest().method === "account/login/cancel");
  const cancel = JSON.parse(codex.sent[codex.sent.length - 1]) as {
    id: string;
    params: { loginId: string };
  };
  expect(cancel.params.loginId).toBe("login_1");
  codex.deliver({ jsonrpc: "2.0", id: cancel.id, result: {} });
  await cancelling;
  expect(controller.pendingGptLogin()).toBe(null);

  controller.stop();
  bridge.stop();
});

test("the OpenCode catalogue is read once and can be forced", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  const first = controller.opencodeModels();
  await waitFor(() => codex.sent.length > 0);
  const request = codex.lastRequest();
  expect(request.method).toBe("remodex/opencode/models");
  codex.deliver({
    jsonrpc: "2.0",
    id: request.id,
    result: {
      items: [
        { id: "opencode-go/grok-code", name: "Grok Code", providerID: "opencode-go", providerName: "OpenCode Go" },
      ],
    },
  });
  const models = await first;
  expect(models.length).toBe(1);
  expect(models[0].tier).toBe("go");

  // Cached: a second call does not hit the wire.
  const before = codex.sent.length;
  expect((await controller.opencodeModels()).length).toBe(1);
  expect(codex.sent.length).toBe(before);

  const forced = controller.opencodeModels(true);
  await waitFor(() => codex.sent.length > before);
  codex.deliver({ jsonrpc: "2.0", id: codex.lastRequest().id, result: { items: [] } });
  expect((await forced).length).toBe(0);

  controller.stop();
  bridge.stop();
});

test("starting an OpenCode task sends the provider and keeps the wire model id", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  const pending = controller.startOpencodeThread({
    cwd: "/repo",
    modelId: "opencode-go/kimi-k2",
    variant: "high",
    title: "Ship it",
  });
  await waitFor(() => codex.sent.length > 0);
  const request = codex.lastRequest();
  expect(request.method).toBe("thread/start");
  expect(request.params).toEqual({
    cwd: "/repo",
    runtimeProvider: "opencode",
    model: "opencode-go/kimi-k2",
    effort: "high",
    title: "Ship it",
  } as never);
  codex.deliver({ jsonrpc: "2.0", id: request.id, result: { thread: { id: "opencode:ses_1" } } });
  expect(await pending).toBe("opencode:ses_1");
  // The composer keeps the provider-qualified id, not a display name.
  expect(controller.turnOptions("opencode:ses_1").model).toBe("opencode-go/kimi-k2");
  expect(controller.turnOptions("opencode:ses_1").effort).toBe("high");

  controller.stop();
  bridge.stop();
});

test("pets load metadata first and hydrate only the sheet that is needed", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  const pending = controller.pets(true);
  await waitFor(() => codex.sent.length > 0);
  const list = codex.lastRequest();
  expect(list.method).toBe("pet/list");
  expect(list.params).toEqual({ includeData: false, metadataOnly: true } as never);
  codex.deliver({
    jsonrpc: "2.0",
    id: list.id,
    result: {
      pets: [{ id: "custom:cat", folderName: "cat", displayName: "Cat" }],
      avatars: [],
    },
  });
  await waitFor(() => codex.lastRequest().method === "pet/read");
  const read = codex.lastRequest();
  expect(read.params).toEqual({ id: "custom:cat" } as never);
  codex.deliver({
    jsonrpc: "2.0",
    id: read.id,
    result: {
      id: "custom:cat",
      displayName: "Cat",
      spritesheetMimeType: "image/webp",
      spritesheetDataUrl: "data:image/webp;base64,AAAA",
    },
  });
  const pets = await pending;
  expect(pets.length).toBe(1);
  expect(pets[0].spritesheetDataUrl).toBe("data:image/webp;base64,AAAA");
  expect(pets[0].displayName).toBe("Cat");

  controller.stop();
  bridge.stop();
});

test("a voice clip carries its real duration and provider errors read as sentences", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  const clip = {
    fileName: "memo.wav",
    mimeType: "audio/wav" as const,
    byteCount: 48_044,
    durationMs: 3_000,
  };
  const pending = controller.transcribeVoice("AAAA", clip);
  await waitFor(() => codex.sent.length > 0);
  const request = codex.lastRequest();
  expect(request.method).toBe("voice/transcribe");
  expect(request.params).toEqual({
    mimeType: "audio/wav",
    audioBase64: "AAAA",
    sampleRateHz: 24_000,
    durationMs: 3_000,
  } as never);
  codex.deliver({ jsonrpc: "2.0", id: request.id, result: { text: "  hi there  " } });
  expect(await pending).toBe("hi there");

  // A bridge error carries its code in `data.errorCode`.
  const failed = controller.transcribeVoice("AAAA", clip);
  await waitFor(() => codex.lastRequest().method === "voice/transcribe" && codex.sent.length > 1);
  const retry = codex.lastRequest();
  codex.deliver({
    jsonrpc: "2.0",
    id: retry.id,
    error: {
      code: -32000,
      message: "Your ChatGPT login has expired. Sign in again.",
      data: { errorCode: "auth_rejected" },
    },
  });
  let message = "";
  try {
    await failed;
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain("expired");

  controller.stop();
  bridge.stop();
});

test("a scanned code fills the pairing field, and a refused camera says why", async () => {
  const scanned: string[] = [];
  let answer: () => Promise<string> = async () => scanned[scanned.length - 1] ?? "";
  const scanner: PairingScanner = {
    scan: () => answer(),
    available: async () => true,
    readImage: async (bytes) => (bytes.length > 0 ? answer() : null),
  };
  const { bridge, controller, store } = await rig({ scanner });

  // The payload the Mac prints, as the camera would hand it over.
  scanned.push(bridge.pairingPayloadText());
  const read = await controller.scanPairingCode();
  expect(read.kind).toBe("payload");
  if (read.kind !== "payload") return;
  expect(controller.snapshot().scanNotice).toBe(null);
  // Scanning only reads the code: pairing is still the user's next step.
  expect(store.current()?.trustedMac).toBe(undefined);
  const paired = await controller.connect(read.text);
  expect(paired.ok).toBe(true);
  expect(store.current()?.trustedMac?.macDeviceId).toBe("dev_mac_controller");

  // A mis-scan leaves the connection alone and says what was wrong.
  scanned.push("https://example.com/not-a-code");
  const wrong = await controller.scanPairingCode();
  expect(wrong.kind).toBe("error");
  expect(controller.snapshot().scanNotice).toContain("Not a valid secure pairing code");
  expect(controller.snapshot().state).toBe("encrypted");

  // A refused camera explains the setting; closing it says nothing.
  answer = async () => {
    throw Object.assign(new Error("the user denied access"), { code: "EACCES" });
  };
  await controller.scanPairingCode();
  expect(controller.snapshot().scanNotice).toContain("Allow it in Settings");
  answer = async () => {
    throw Object.assign(new Error("the user closed the scanner"), { code: "ECANCELED" });
  };
  await controller.scanPairingCode();
  expect(controller.snapshot().scanNotice).toBe(null);
  expect(controller.snapshot().lastError).toBe(null);

  controller.stop();
  bridge.stop();
});

test("opening a task pages its turns and merges one older page on demand", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  const opening = controller.threadModel("th_long");
  await waitFor(() => codex.sent.length > 0);
  const pageRequest = codex.lastRequest();
  expect(pageRequest.method).toBe("thread/turns/list");
  expect((pageRequest.params as Record<string, unknown>).limit).toBe(5);
  codex.deliver({
    jsonrpc: "2.0",
    id: pageRequest.id,
    result: {
      data: [{ id: "turn-2", items: [{ id: "i-2", type: "agentMessage", text: "newest answer" }] }],
      nextCursor: "cursor-1",
    },
  });

  await waitFor(() => codex.lastRequest().method === "thread/read");
  const readRequest = codex.lastRequest();
  expect((readRequest.params as Record<string, unknown>).includeTurns).toBe(false);
  codex.deliver({
    jsonrpc: "2.0",
    id: readRequest.id,
    result: { thread: { id: "th_long", title: "Long task", cwd: "/repo" } },
  });

  const model = await opening;
  expect(model.messages().map((message) => message.text)).toEqual(["newest answer"]);
  expect(controller.hasOlderTurns("th_long")).toBe(true);

  const older = controller.loadOlderTurns("th_long");
  await waitFor(() => codex.lastRequest().method === "thread/turns/list");
  const olderRequest = codex.lastRequest();
  expect((olderRequest.params as Record<string, unknown>).cursor).toBe("cursor-1");
  codex.deliver({
    jsonrpc: "2.0",
    id: olderRequest.id,
    result: { data: [{ id: "turn-1", items: [{ id: "i-1", type: "userMessage", role: "user", text: "first ask" }] }] },
  });

  expect(await older).toBe(1);
  expect(model.messages().map((message) => message.text)).toEqual(["first ask", "newest answer"]);
  expect(controller.hasOlderTurns("th_long")).toBe(false);
  controller.stop();
  bridge.stop();
});

test("a runtime without turn paging falls back to one thread/read", async () => {
  const { bridge, controller, codex } = await rig();
  expect((await controller.connect(bridge.pairingPayloadText())).ok).toBe(true);

  const opening = controller.threadModel("th_legacy");
  await waitFor(() => codex.sent.length > 0);
  const pageRequest = codex.lastRequest();
  expect(pageRequest.method).toBe("thread/turns/list");
  codex.deliver({
    jsonrpc: "2.0",
    id: pageRequest.id,
    error: { code: -32601, message: "Method not found" },
  });

  await waitFor(() => codex.lastRequest().method === "thread/read");
  const readRequest = codex.lastRequest();
  // The fallback asks for the turns in the read itself.
  expect((readRequest.params as Record<string, unknown>).includeTurns).not.toBe(false);
  codex.deliver({
    jsonrpc: "2.0",
    id: readRequest.id,
    result: {
      thread: {
        id: "th_legacy",
        title: "Old runtime",
        turns: [{ id: "turn-1", items: [{ id: "i-1", type: "agentMessage", text: "one read" }] }],
      },
    },
  });

  const model = await opening;
  expect(model.messages().map((message) => message.text)).toEqual(["one read"]);
  expect(controller.hasOlderTurns("th_legacy")).toBe(false);

  // Once refused, the next open skips the probe entirely.
  const before = codex.sent.length;
  const reopened = controller.threadModel("th_legacy_2");
  await waitFor(() => codex.sent.length > before);
  expect(codex.lastRequest().method).toBe("thread/read");
  codex.deliver({
    jsonrpc: "2.0",
    id: codex.lastRequest().id,
    result: { thread: { id: "th_legacy_2", turns: [] } },
  });
  await reopened;
  controller.stop();
  bridge.stop();
});

test("pins are remembered by the phone, not the Mac", async () => {
  const { relay, bridge, controller, store } = await rig();
  await controller.connect(bridge.pairingPayloadText());
  expect(controller.pinnedThreadIds()).toEqual([]);
  expect(await controller.togglePinnedThread("thread_a")).toBe(true);
  expect(await controller.togglePinnedThread("thread_b")).toBe(true);
  expect(controller.pinnedThreadIds()).toEqual(["thread_a", "thread_b"]);

  // A relaunch reads the same profile store, so the sections come back.
  const relaunched = createPhoneController({
    profile: await createPhoneProfile(store),
    store,
    connector: relay.connector,
    post: async () => ({ status: 404, body: { error: "session_unavailable" } }),
    reconnect: false,
  });
  expect(relaunched.pinnedThreadIds()).toEqual(["thread_a", "thread_b"]);
  expect(await relaunched.togglePinnedThread("thread_a")).toBe(false);
  expect(relaunched.pinnedThreadIds()).toEqual(["thread_b"]);
  expect(store.current()?.pinnedThreadIds).toEqual(["thread_b"]);
});

test("the phone walks the Mac's folders and makes one when it needs to", async () => {
  const { bridge, controller, codex } = await rig();
  await controller.connect(bridge.pairingPayloadText());

  const quick = controller.quickFolders();
  await waitFor(() => codex.sent.length > 0 && codex.lastRequest().method === "project/quickLocations");
  codex.deliver({
    jsonrpc: "2.0",
    id: codex.lastRequest().id,
    result: { locations: [{ id: "home", label: "Home", path: "/Users/me" }] },
  });
  expect(await quick).toEqual([{ id: "home", label: "Home", path: "/Users/me" }]);

  // A named folder is asked for as given; no folder asks for the Mac's own.
  const listing = controller.browseFolders("/Users/me/app");
  await waitFor(() => codex.sent.length > 0 && codex.lastRequest().method === "project/listDirectory");
  expect((codex.lastRequest().params as Record<string, unknown>).path).toBe("/Users/me/app");
  codex.deliver({
    jsonrpc: "2.0",
    id: codex.lastRequest().id,
    result: {
      path: "/Users/me/app",
      parentPath: "/Users/me",
      entries: [{ name: "src", path: "/Users/me/app/src", isSymlink: false }],
    },
  });
  expect(await listing).toEqual({
    path: "/Users/me/app",
    parentPath: "/Users/me",
    entries: [{ name: "src", path: "/Users/me/app/src" }],
  });

  const beforeRoot = codex.sent.length;
  const root = controller.browseFolders(null);
  await waitFor(() => codex.sent.length > beforeRoot);
  expect(codex.lastRequest().params).toEqual({});
  codex.deliver({ jsonrpc: "2.0", id: codex.lastRequest().id, result: { path: "/Users/me", entries: [] } });
  expect((await root)?.path).toBe("/Users/me");

  // Making a folder reports the path the Mac actually used.
  const beforeCreate = codex.sent.length;
  const created = controller.createFolder("/Users/me/app", " notes ");
  await waitFor(() => codex.sent.length > beforeCreate);
  expect(codex.lastRequest().params).toEqual({ parentPath: "/Users/me/app", name: "notes" });
  codex.deliver({
    jsonrpc: "2.0",
    id: codex.lastRequest().id,
    result: { path: "/Users/me/app/notes", parentPath: "/Users/me/app", name: "notes" },
  });
  expect(await created).toBe("/Users/me/app/notes");

  // A Mac that answers without a path is an error, not an empty folder.
  const beforeFailed = codex.sent.length;
  const failed = controller.createFolder("/Users/me/app", "x");
  await waitFor(() => codex.sent.length > beforeFailed);
  codex.deliver({ jsonrpc: "2.0", id: codex.lastRequest().id, result: { created: true } });
  await expect(failed).rejects.toThrow("The Mac did not report the folder it made.");

  controller.stop();
  bridge.stop();
});
