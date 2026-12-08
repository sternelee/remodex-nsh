// Desktop wiring for the phone role: persisted profile, real relay socket and
// real HTTP resolve. Falls back to a deterministic preview in capability-less
// hosts (tests, web) exactly like the Mac-side controller does.

import { createThreadModel } from "../client/thread-model";
import { exists, mkdir, readFile, writeFile } from "fs/promises";
import {
  createPreferredRelayConnector,
  desktopDataDir,
} from "../bridge/desktop";
import { createNativeHttpPost } from "../relay/native-connector";
import { createTextProfileStore } from "../client/profile";
import type { TrustedMacRecord } from "../client/profile";
import type { PhoneAppearance } from "./phone-appearance";
import type { PhoneUiController, PhoneUiSnapshot } from "./phone-controller";
import type { FolderListing } from "./phone-projects";
import type { ContextUsage } from "./phone-context";
import { reviewPromptText } from "./phone-review";
import { createPhoneController, createPhoneProfile, defaultPhoneTurnOptions } from "./phone-controller";
import { readPairingCode } from "./phone-scan";
import type { PhoneGoalUpdate } from "./phone-goal";
import type { PendingGptLogin } from "./phone-login";

export const PHONE_PREVIEW_NOTICE =
  "This build has no relay or Codex capabilities, so the phone view is a preview; pair it from a desktop build to control a Mac.";

const PROFILE_FILE = "phone-profile.json";

/**
 * What the preview's scanner finds: a payload shaped like the Mac bridge's, far
 * enough in the future to stay readable. Scanning it fills the pairing field, so
 * the flow is visible end to end without a camera.
 */
const PREVIEW_SCANNED_CODE = JSON.stringify({
  v: 2,
  relay: "wss://relay.remodex.dev",
  sessionId: "preview-scan-session",
  macDeviceId: "preview-mac",
  macIdentityPublicKey: "preview-identity-key",
  expiresAt: 4_102_444_800_000,
  displayName: "Studio Mac (preview)",
});

/** What the phone role got on this host: a live controller, or why it could not be built. */
export interface LivePhoneSetup {
  controller: PhoneUiController | null;
  /** Human-readable reason the live link is missing; null when `controller` is live. */
  problem: string | null;
}

/** Builds the live phone controller, reporting (not hiding) why it is unavailable. */
export async function createLivePhoneController(): Promise<LivePhoneSetup> {
  try {
    const dataDir = desktopDataDir();
    const file = `${dataDir}/${PROFILE_FILE}`;
    const store = createTextProfileStore(
      async () => {
        if (!(await exists(file))) return null;
        return await readFile(file, "utf8");
      },
      async (text) => {
        await mkdir(dataDir, { recursive: true }).catch(() => undefined);
        await writeFile(file, text);
      },
    );
    const profile = await createPhoneProfile(store);
    return {
      controller: createPhoneController({
        profile,
        store,
        connector: createPreferredRelayConnector(),
        post: createNativeHttpPost(),
        reconnect: true,
      }),
      problem: null,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { controller: null, problem: `Live phone link unavailable on this host: ${detail}` };
  }
}

/** Deterministic controller used by previews and headless UI tests. */
/** The pretend home directory of the preview host, so paths look real. */
const PREVIEW_HOME = "/Users/preview";

/**
 * The preview's folder tree: a couple of levels deep, enough to walk the picker
 * (open a shortcut, go into a folder, come back up) with no Mac attached.
 */
const previewTree: Record<string, string[]> = {
  [PREVIEW_HOME]: ["Developer", "Documents"],
  [`${PREVIEW_HOME}/Developer`]: ["remodex", "notes"],
  [`${PREVIEW_HOME}/Documents`]: ["Codex"],
  [`${PREVIEW_HOME}/Developer/remodex`]: ["src", "docs"],
  [`${PREVIEW_HOME}/Developer/notes`]: [],
  [`${PREVIEW_HOME}/Documents/Codex`]: [],
  [`${PREVIEW_HOME}/Developer/remodex/src`]: [],
  [`${PREVIEW_HOME}/Developer/remodex/docs`]: [],
};

function previewListing(path: string | null): FolderListing | null {
  const requested = (path ?? "").trim() || PREVIEW_HOME;
  const children = previewTree[requested];
  if (!children) return null;
  const parent = requested === PREVIEW_HOME ? null : requested.replace(/\/[^/]+$/, "");
  return {
    path: requested,
    parentPath: parent || null,
    entries: [...children]
      .sort((left, right) => left.localeCompare(right))
      .map((name) => ({ name, path: `${requested}/${name}` })),
  };
}

/** A plausible half-full window, so the preview shows the bar at rest. */
const previewContextUsage: ContextUsage = { used: 41_800, limit: 200_000, percent: 21 };

export function previewPhoneController(): PhoneUiController {
  let linked = false;
  // The preview keeps its sign-in in memory, so the flow is visible without a Mac.
  const PREVIEW_LOGIN: PendingGptLogin = {
    loginId: "preview-login",
    authUrl: "https://chatgpt.com/auth/login?preview=1",
    startedAt: 0,
    expiresAt: null,
  };
  let previewLogin: PendingGptLogin | null = null;
  let snapshot: PhoneUiSnapshot = {
    state: "idle",
    displayName: "Studio Mac (preview)",
    relayUrl: "wss://relay.remodex.dev",
    sessionId: "preview-session",
    lastError: null,
    pairingPaste: null,
    scanNotice: null,
  };
  const sample = [
    {
      id: "preview-thread-1",
      title: "Fix the flaky handshake test",
      preview: "The phone reconnects after the Mac restarts",
      cwd: "~/code/remodex",
      updatedAt: null,
      updatedLabel: "preview",
      automationSource: null,
      worktreeOriginPath: null,
      runtimeSettings: null,
    },
    {
      id: "preview-thread-2",
      title: "Draft the release notes",
      preview: "Summarize the Rust core extraction",
      cwd: "~/code/remodex",
      updatedAt: null,
      updatedLabel: "preview",
      automationSource: "pullRequestFix" as const,
      worktreeOriginPath: null,
      runtimeSettings: null,
    },
  ];
  const previewMacs: TrustedMacRecord[] = [
    {
      macDeviceId: "preview-mac",
      relayUrl: "wss://relay.remodex.dev",
      displayName: "Studio Mac (preview)",
    },
  ];

  return {
    snapshot: () => snapshot,
    refresh: () => undefined,
    connect: async () => {
      snapshot = { ...snapshot, lastError: PHONE_PREVIEW_NOTICE };
      return { ok: false, message: PHONE_PREVIEW_NOTICE };
    },
    // The preview has no camera: it answers with a payload this preview also
    // prints, so the pairing screen shows the flow end to end without a Mac.
    scanPairingCode: async () => readPairingCode(PREVIEW_SCANNED_CODE, Date.now()),

    readPairingImage: async () => readPairingCode(PREVIEW_SCANNED_CODE, Date.now()),
    disconnect: () => {
      linked = false;
      snapshot = { ...snapshot, state: "idle" };
    },
    ready: async () => undefined,
    resumeAfterBackground: async () => false,
    recoverOpenThreads: async () => [],
    bridgeInfo: async () => ({
      bridgeVersion: null,
      latestVersion: null,
      hostPlatform: null,
      transportMode: null,
      updateAvailable: false,
    }),
    terminalOutput: () => "",
    terminalRunning: () => false,
    terminalStatus: () => "Shell stopped · 0 lines · 0 B",
    startTerminal: async () => undefined,
    sendTerminalCommand: async () => undefined,
    stopTerminal: async () => undefined,
    clearTerminal: () => undefined,
    appearance: () => ({ textScale: "default", bubble: "muted" }),
    setAppearance: async (patch: Partial<PhoneAppearance>) => ({
      textScale: patch.textScale ?? "default",
      bubble: patch.bubble ?? "muted",
    }),
    alertsEnabled: () => true,
    setAlertsEnabled: async (enabled: boolean) => enabled,
    composerDefaults: () => ({ model: "", effort: "", serviceTier: "default", accessMode: "on-request" }),
    setComposerDefaults: async () => ({ model: "", effort: "", serviceTier: "default", accessMode: "on-request" }),
    // A tiny folder tree, so the picker can be walked without a Mac.
    quickFolders: async () => [
      { id: "home", label: "Home", path: PREVIEW_HOME },
      { id: "developer", label: "Developer", path: `${PREVIEW_HOME}/Developer` },
      { id: "documents", label: "Documents", path: `${PREVIEW_HOME}/Documents` },
    ],
    browseFolders: async (path: string | null) => previewListing(path),
    createFolder: async (parentPath: string, name: string) => {
      const created = `${parentPath.replace(/\/+$/, "")}/${name.trim()}`;
      previewTree[created] = [];
      return created;
    },
    // A copy each call, so the app re-renders when a nickname changes in place.
    trustedMacs: () => previewMacs.map((mac) => ({ ...mac })),
    activeMacId: () => "preview-mac",
    forgetMac: async () => undefined,
    // The preview keeps the nickname in memory, so the card behaves like the live one.
    renameMac: async (macDeviceId: string, nickname: string | null) => {
      const trimmed = (nickname ?? "").trim();
      for (const mac of previewMacs) {
        if (mac.macDeviceId !== macDeviceId) continue;
        if (trimmed) mac.nickname = trimmed;
        else delete mac.nickname;
      }
    },
    switchToMac: async () => ({ ok: false, message: "The preview host has no relay connection." }),
    listThreads: async () => sample,
    listArchivedThreads: async () => [],
    readWorkspaceImage: async (path: string) => ({
      path,
      fileName: path.split("/").pop() ?? path,
      mimeType: "image/png",
      byteLength: 68,
      mtimeMs: null,
      previewMaxPixelDimension: 1600,
      // A 1x1 transparent PNG, so the preview card has something to show.
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
      notModified: false,
    }),
    gitStatus: async () => ({
      isRepo: true,
      repoRoot: "/repo",
      branch: "main",
      tracking: "origin/main",
      dirty: false,
      ahead: 0,
      behind: 0,
      state: "up_to_date" as const,
      canPush: true,
      files: [],
    }),
    runGitAction: async () => ({ status: { state: "up_to_date" } }),
    readWorkspaceFile: async (path: string) => ({
      path,
      fileName: path.split("/").pop() ?? path,
      byteLength: 42,
      mtimeMs: null,
      encoding: "utf-8",
      content: "// preview file content\n",
      lineCount: 1,
      notModified: false,
    }),
    revertPreview: async () => ({
      canRevert: true,
      affectedFiles: ["src/ui/live-phone.ts"],
      conflicts: [],
      unsupportedReasons: [],
      stagedFiles: [],
    }),
    revertApply: async () => ({ success: true, revertedFiles: ["src/ui/live-phone.ts"], conflicts: [], unsupportedReasons: [], stagedFiles: [] }),
    planModeSupported: async () => true,
    opencodeModels: async () => [
      {
        id: "opencode/kimi-k2.5",
        name: "kimi-k2.5",
        providerId: "opencode",
        providerName: "OpenCode Zen",
        tier: "zen",
        variants: [{ id: "high", reasoningEffort: "high" }],
        defaultVariant: null,
      },
      {
        id: "opencode/deepseek-v4-flash-free",
        name: "deepseek-v4-flash-free",
        providerId: "opencode",
        providerName: "OpenCode Zen",
        tier: "free",
        variants: [],
        defaultVariant: null,
      },
    ],
    startOpencodeThread: async () => "opencode:ses_preview",
    piModels: async () => [
      {
        id: "pi/anthropic/claude-sonnet-4-5",
        name: "Claude Sonnet 4.5",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        tier: "reasoning",
        contextWindow: 200_000,
      },
      {
        id: "pi/openai/gpt-5.1-codex",
        name: "GPT-5.1 Codex",
        provider: "openai",
        modelId: "gpt-5.1-codex",
        tier: "reasoning",
        contextWindow: 400_000,
      },
    ],
    startPiThread: async () => "pi:preview-session",
    pets: async () => [
      {
        id: "custom:atlas",
        folderName: "atlas",
        displayName: "Atlas",
        description: "A custom Codex pet.",
        spritesheetDataUrl: "data:image/webp;base64,UklGRg==",
        spritesheetMimeType: "image/webp",
        spritesheetByteLength: 12_288,
      },
    ],
    skills: async () => [],
    plugins: async () => [],
    fileMatches: async (_roots, query) =>
      [
        { root: "/repo", absolutePath: "/repo/src/ui/live-phone.ts", path: "src/ui/live-phone.ts", fileName: "live-phone.ts", score: 120, indices: [] },
        { root: "/repo", absolutePath: "/repo/src/ui/phone-controller.ts", path: "src/ui/phone-controller.ts", fileName: "phone-controller.ts", score: 90, indices: [] },
      ].filter((match) => !query || match.path.includes(query)),
    modelOptions: async () => [{ id: "gpt-5.4", model: "gpt-5.4", displayName: "GPT-5.4", description: "", isDefault: true, supportsFastMode: true, supportedEfforts: ["low", "medium", "high"], defaultEffort: "medium" }],
    threadModel: async (threadId) => {
      const model = createThreadModel(threadId);
      model.applyThreadRead({
        thread: { id: threadId, title: "Fix the flaky handshake test" },
        turns: [
          {
            id: "preview-turn",
            items: [
              { id: "p1", type: "userMessage", role: "user", text: "Make the reconnect test deterministic." },
              { id: "p2", type: "reasoning", text: "The test waits on a timer; replace it with a settle hook." },
              {
                id: "p3",
                type: "agentMessage",
                text: "Done — the test now awaits the bridge's settle().",
                filePath: "/repo/CodexMobile/Bridge.swift",
              },
              {
                id: "p4",
                type: "fileChange",
                text: "Screenshot of the pairing sheet",
                filePath: "/repo/CodexMobile/pairing.png",
              },
            ],
          },
        ],
      });
      return model;
    },
    sendPromptWithImages: async () => {
      throw new Error(PHONE_PREVIEW_NOTICE);
    },
    answerUserInput: async () => {
      throw new Error(PHONE_PREVIEW_NOTICE);
    },
    resolveApproval: async () => {
      throw new Error(PHONE_PREVIEW_NOTICE);
    },
    queuedPrompts: () => [],
    takeQueuedPrompt: () => null,
    dropQueuedPrompt: () => undefined,
    steerTurn: async () => {
      throw new Error(PHONE_PREVIEW_NOTICE);
    },
    updateThreadSettings: async () => {
      throw new Error(PHONE_PREVIEW_NOTICE);
    },
    turnOptions: () => defaultPhoneTurnOptions(),
    setTurnOptions: () => defaultPhoneTurnOptions(),
    applyThreadRuntimeSettings: () => defaultPhoneTurnOptions(),
    accessMode: () => "on-request" as const,
    setAccessMode: async (_threadId, mode) => mode,
    archiveThread: async () => undefined,
    renameThread: async (_threadId, name) => name.trim(),
    forkThread: async () => ({ threadId: "preview-thread-fork", title: "Fork of a preview task" }),
    // The preview has no runtime to start a task in, and saying so is clearer
    // than inventing a task that cannot be opened.
    startThread: async () => ({ threadId: null, title: null }),
    pinnedThreadIds: () => ["preview-thread-1"],
    togglePinnedThread: async () => true,
    compactThread: async () => undefined,
    // Enough of a window to show what the ring looks like without a Mac.
    // A preview review has no runtime behind it; the row text is still real.
    startReview: async (_threadId, target) => reviewPromptText(target),
    contextUsage: () => previewContextUsage,
    refreshContextUsage: async () => previewContextUsage,
    followActivity: async () => undefined,
    unfollowActivity: async () => undefined,
    activity: () => null,
    searchThreads: (query, threads) => {
      const needle = query.trim().toLowerCase();
      if (!needle) return threads;
      return threads.filter((thread) => (thread.title ?? "").toLowerCase().includes(needle));
    },
    notificationFeed: () => [],
    pendingRequests: () => [],
    request: () => Promise.reject(new Error(PHONE_PREVIEW_NOTICE)),
    transcribeVoice: async () => "This is a preview transcript.",
    onPendingChange: () => {},
    onNotification: () => () => {},
    openThreadModel: () => null,
    hasOlderTurns: () => false,
    loadOlderTurns: async () => 0,
    openThread: async (threadId) => {
      const thread = sample.find((item) => item.id === threadId);
      return [
        { id: `${threadId}-1`, role: "user", text: thread ? thread.preview : "Preview task" },
        { id: `${threadId}-2`, role: "assistant", text: "This task has no live turns in preview mode." },
      ];
    },
    sendPrompt: async () => {
      linked = true;
      return "preview-turn";
    },
    interruptTurn: async () => undefined,
    rateLimits: async () => [
      { id: "primary-primary", label: "5h", window: { usedPercent: 42, durationMins: 300, resetsAt: null } },
      { id: "primary-secondary", label: "Weekly", window: { usedPercent: 18, durationMins: 10080, resetsAt: null } },
    ],
    lastRateLimits: () => [],
    threadGoal: async () => null,
    lastThreadGoal: () => null,
    setThreadGoal: async (threadId: string, update: PhoneGoalUpdate) => ({
      threadId,
      objective: update.objective ?? "",
      status: update.status ?? "active",
      tokenBudget: typeof update.tokenBudget === "number" ? update.tokenBudget : null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: 0,
      updatedAt: 0,
    }),
    clearThreadGoal: async () => true,
    approveGuardianRetry: async () => undefined,
    guardianReview: () => null,
    startGptLogin: async () => {
      linked = true;
      previewLogin = PREVIEW_LOGIN;
      return PREVIEW_LOGIN;
    },
    startGptLoginOnMac: async () => {
      linked = true;
      previewLogin = PREVIEW_LOGIN;
      return PREVIEW_LOGIN;
    },
    cancelGptLogin: async () => {
      previewLogin = null;
    },
    completeGptLogin: async () => {
      // The preview has no Codex to exchange the call-back, so it just signs in.
      linked = true;
      previewLogin = null;
    },
    receiveGptLoginCallback: async () => false,
    pendingGptLogin: () => previewLogin,
    pendingGptLoginCallback: () => null,
    lastAccountAlerts: () => [],
    accountRevision: () => 0,
    takeReplacedThread: () => null,
    accountLines: async () => [
      { label: "ChatGPT", value: linked ? "Signed in" : "Not signed in" },
      { label: "Transport", value: "preview" },
    ],
    onStateChange: () => undefined,
    profileRecord: () => ({
      phoneDeviceId: "dev_preview_phone",
      stored: { kind: "identity", x: "", d: "" },
      trustedMac: { macDeviceId: "dev_preview_mac", relayUrl: "wss://relay.remodex.dev", displayName: "Studio Mac (preview)" },
    }),
    stop: () => undefined,
  };
}
