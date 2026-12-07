import { expect, test } from "nsh/test";
import { createMemoryRelay } from "../src/client/memory-relay";
import { createPhoneController, createPhoneProfile } from "../src/ui/phone-controller";
import { createMemoryProfileStore } from "../src/client/profile";
import { createBridgeSession, type BridgeSession } from "../src/bridge/session";
import { generateDeviceIdentity } from "../src/secure/keys";
import {
  createGitHandler,
  createPetHandler,
  createPushRegistrationHandler,
} from "../src/bridge/local-handlers";
import { createTerminalHandler, createTerminalOperations, TERMINAL_OUTPUT_METHOD } from "../src/bridge/terminal";
import type { GitOperations } from "../src/bridge/git";
import type { PetOperations } from "../src/bridge/pet";
import type { PushServiceClient } from "../src/bridge/push";
import type { BridgeHandler } from "../src/bridge/router";

/**
 * The phone's Tools screen drives bridge-owned subsystems over the same E2EE channel as
 * prompts. These tests call those methods through a real bridge session (memory relay, real
 * handshake) and assert the Mac-side handlers actually ran.
 */

interface Rig {
  bridge: BridgeSession;
  controller: Awaited<ReturnType<typeof createPhoneController>>;
  pairingText: string;
  terminalWrites: string[];
  pushRegistrations: Array<{ deviceToken: string; alertsEnabled: boolean; apnsEnvironment: string }>;
  stop(): void;
}

function stubGit(): GitOperations {
  return {
    resolveCwd: async () => "/repo",
    status: async () => ({
      branch: "main",
      ahead: 0,
      behind: 0,
      tracking: "origin/main",
      clean: true,
      staged: [],
      unstaged: [],
      untracked: [],
    }),
    diff: async () => ({ patch: "diff --git a/remodex b/remodex" }),
    commit: async (_cwd: string, params?: { message?: unknown } | null) => ({
      hash: "abc1234",
      branch: "main",
      summary: typeof params?.message === "string" ? params.message.split("\n")[0] : "",
    }),
  } as unknown as GitOperations;
}

function stubPets(): PetOperations {
  return {
    list: async () => ({
      avatarDirectory: "/pets",
      petDirectory: "/pets",
      avatars: [],
      pets: [{ id: "nimbus", folderName: "nimbus", kind: "pet", displayName: "Nimbus" }],
      errors: [],
    }),
  } as unknown as PetOperations;
}

function stubPush(registrations: Rig["pushRegistrations"]): PushServiceClient {
  return {
    hasConfiguredBaseUrl: true,
    registerDevice: async (params: {
      deviceToken: string;
      alertsEnabled: boolean;
      apnsEnvironment: "production" | "development";
    }) => {
      registrations.push(params);
      return { ok: true, pushEnabled: true };
    },
  } as unknown as PushServiceClient;
}

async function pairRig(): Promise<Rig> {
  const relay = createMemoryRelay();
  const mac = await generateDeviceIdentity("dev_mac_tools");
  const terminalWrites: string[] = [];
  const pushRegistrations: Rig["pushRegistrations"] = [];
  let bridge: BridgeSession | null = null;

  const terminal = createTerminalOperations({
    spawn: () => {
      let stdout: ((chunk: string) => void) | null = null;
      return {
        write: (text: string) => {
          terminalWrites.push(text);
          stdout?.(`ran ${text.trim()}\n`);
        },
        kill: () => undefined,
        onStdout: (handler) => {
          stdout = handler;
        },
        onStderr: () => undefined,
        onExit: () => undefined,
      };
    },
    command: "/bin/zsh",
    args: ["-i"],
    onOutput: (chunk) => bridge?.notifyPhone(TERMINAL_OUTPUT_METHOD, { data: chunk }),
  });

  const handlers: BridgeHandler[] = [
    createGitHandler(stubGit()),
    createTerminalHandler(terminal),
    createPetHandler(stubPets()),
    createPushRegistrationHandler(stubPush(pushRegistrations)),
  ];

  bridge = createBridgeSession({
    sessionId: "session_tools",
    relayUrl: "wss://relay.test",
    displayName: "Tools Mac",
    identity: mac.identity,
    connector: relay.connector,
    codex: { send: () => undefined, onMessage: () => undefined },
    account: { readStatus: async () => ({ status: "not_logged_in" }) },
    extraHandlers: handlers,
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
  const active = bridge;
  return {
    bridge,
    controller,
    pairingText,
    terminalWrites,
    pushRegistrations,
    stop: () => {
      controller.stop();
      active.stop();
    },
  };
}

async function waitFor(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const started = Date.now();
  while (!(check())) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// The terminal here is a stub on purpose: this suite proves the RPC plumbing
// (start/write/status/stop and the streamed output notification), while a real
// `/bin/sh` under a real PTY is covered end-to-end by tools/e2e-harness.mjs.
test("the phone runs git tools and drives the shell API through the encrypted channel", async () => {
  const rig = await pairRig();
  const result = await rig.controller.connect(rig.pairingText);
  expect(result.ok).toBe(true);
  await waitFor(() => rig.controller.snapshot().state === "encrypted");

  const status = (await rig.controller.request("git/status", { cwd: "/repo" })) as { branch?: string };
  expect(status.branch).toBe("main");

  const diff = (await rig.controller.request("git/diff", { cwd: "/repo" })) as { patch?: string };
  expect(diff.patch).toContain("diff --git");

  const commit = (await rig.controller.request("git/commit", {
    cwd: "/repo",
    message: "Ship tools from the phone\n\nBody",
  })) as { hash?: string; summary?: string };
  expect(commit.hash).toBe("abc1234");
  expect(commit.summary).toBe("Ship tools from the phone");

  // Stub spawn: the phone's bytes reach the session, and the session's output
  // comes back as a notification. Real shell behavior lives in the e2e harness.
  const started = (await rig.controller.request("terminal/start", {})) as { running?: boolean };
  expect(started.running).toBe(true);
  await rig.controller.request("terminal/write", { data: "echo hi\n" });
  await waitFor(() => rig.terminalWrites.some((entry) => entry.includes("echo hi")));
  await waitFor(() =>
    rig.controller.notificationFeed().some((entry) => entry.method === TERMINAL_OUTPUT_METHOD)
  );
  const feed = rig.controller.notificationFeed().find((entry) => entry.method === TERMINAL_OUTPUT_METHOD);
  expect(feed?.summary).toContain("ran echo hi");

  const shellStatus = (await rig.controller.request("terminal/status", {})) as { running?: boolean };
  expect(shellStatus.running).toBe(true);
  await rig.controller.request("terminal/stop", {});
  rig.stop();
});

test("the phone registers its APNs token and lists the Mac's pets", async () => {
  const rig = await pairRig();
  await rig.controller.connect(rig.pairingText);
  await waitFor(() => rig.controller.snapshot().state === "encrypted");

  const registration = (await rig.controller.request("notifications/push/register", {
    deviceToken: "aabbccdd00112233",
    alertsEnabled: true,
    appEnvironment: "development",
  })) as { ok?: boolean; completionPushEnabled?: boolean; apnsEnvironment?: string };
  expect(registration.ok).toBe(true);
  expect(registration.completionPushEnabled).toBe(true);
  expect(registration.apnsEnvironment).toBe("development");
  expect(rig.pushRegistrations).toEqual([
    { deviceToken: "aabbccdd00112233", alertsEnabled: true, apnsEnvironment: "development" },
  ]);

  const pets = (await rig.controller.request("pet/list", {})) as { pets?: Array<{ displayName?: string }> };
  expect(pets.pets?.map((pet) => pet.displayName)).toEqual(["Nimbus"]);
  rig.stop();
});

test("tool calls report a clear failure when the Mac is not paired", async () => {
  const rig = await pairRig();
  let message = "";
  try {
    await rig.controller.request("git/status", {});
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain("not connected");
  rig.stop();
});
