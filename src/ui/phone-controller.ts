// Phone-role controller for the nsh UI.
//
// Owns one `PhoneSession` plus the persisted profile, and exposes the small,
// UI-shaped surface App.tsx needs. Everything is injectable so the same
// controller is exercised headlessly in tests.

import { createPhoneSession, type PhoneConnectionState, type PhoneSession } from "../client/phone-session";
import {
  activeTrustedMac,
  createMemoryProfileStore,
  renameTrustedMac,
  trustedMacName,
  trustedMacsOf,
  type PhoneProfile,
  type PhoneProfileStore,
  type TrustedMacRecord,
} from "../client/profile";
import type { RelayConnector } from "../relay/client";
import type { HttpPost } from "../relay/trusted-session";
import { generateDeviceIdentity, importIdentity, type IdentityWithKey } from "../secure/keys";
import { parsePairingPayload, type PairingPayload } from "../secure/protocol";
import {
  chronologicalTurns,
  decodeTurnsPage,
  OLDER_TURN_PAGE_SIZE,
  threadMetadataFromRead,
  TURN_PAGE_SIZE,
  turnPaginationUnsupported,
  turnsListParams,
} from "./thread-paging";
import type { FolderListing, QuickFolder } from "./phone-projects";
import { createdFolderPath, folderListing, quickFolders } from "./phone-projects";
import { contextUsageFromNotification, contextUsageFromReply, mergeContextUsage } from "./phone-context";
import { reviewPromptText, reviewStartParams } from "./phone-review";
import type { CodexReviewTarget } from "./phone-review";
import type { ContextUsage } from "./phone-context";
import { createThreadModel, type ThreadModel } from "../client/thread-model";
import { randomId } from "../core/encoding";
import { bridgeInfoFrom, type PhoneBridgeInfo } from "./phone-bridge";
import { TERMINAL_OUTPUT_METHOD } from "../bridge/terminal";
import { createTerminalBuffer, terminalInput, terminalStatusLine } from "./phone-terminal";
import {
  normalizeAppearance,
  type PhoneAppearance,
} from "./phone-appearance";
import { createActivityMirror, type PhoneActivityEntry } from "./phone-activity";
import { filePreviewFrom, type PhoneFilePreview } from "./phone-file-preview";
import {
  IMAGE_PREVIEW_MAX_PIXEL_DIMENSION,
  imagePreviewFrom,
  type PhoneImagePreview,
} from "./phone-images";
import {
  applyGitProgress,
  GIT_STACKED_PROGRESS_METHOD as STACKED_PROGRESS_METHOD,
  gitAction,
  gitStatusFrom,
  parseGitPhase,
  parseGitPhaseStatus,
  plannedGitPhases,
  startGitProgress,
  type GitProgress,
  type PhoneGitStatus,
  type TurnGitActionKind,
} from "./phone-git";
import {
  revertPreviewFrom,
  revertResultFrom,
  type PhoneRevertPreview,
  type PhoneRevertResult,
} from "./phone-revert";
import {
  normalizeModelList,
  supportsPlanCollaborationMode,
  type PhoneModelOption,
} from "./phone-models";
import { decodeFileMatches, rankFileMatches, type PhoneFileMatch } from "./phone-files";
import { withoutQueuedPrompt } from "./phone-queue";
import {
  decodeOpencodeModels,
  isOpencodeThread,
  opencodeThreadStartParams,
  tierForModelId,
  type OpencodeModelOption,
  type OpencodeTier,
} from "./phone-opencode";
import { decodePiModels, piThreadStartParams, type PiModelOption } from "./phone-pi";
import { decodePets, decodePet, type PetCatalogEntry } from "./pet-atlas";
import {
  currentCallback,
  currentLogin,
  decodeLoginStart,
  isExpectedLoginCallback,
  loginCallbackScheme,
  loginCallbackFrom,
  loginCompleteParams,
  loginStartParams,
  type GptLoginCallback,
  type GptLoginStart,
  type PendingGptLogin,
} from "./phone-login";
import {
  GUARDIAN_RETRY_EXPIRED_REASON,
  GUARDIAN_RETRY_UNREACHABLE_REASON,
  GuardianRetryTokens,
  guardianRetryParams,
  guardianReviewFrom,
  type GuardianReview,
} from "./phone-guardian";
import {
  GOAL_EPHEMERAL_MESSAGE,
  GOAL_UNSUPPORTED_MESSAGE,
  goalErrorMessage,
  goalFromReply,
  goalSetParams,
  type PhoneGoalUpdate,
  type PhoneThreadGoal,
} from "./phone-goal";
import {
  decodePlugins,
  decodeSkills,
  mentionablePlugins,
  mentionInputItems,
  mergeSkills,
  type PhoneMentionSelection,
  type PhonePlugin,
  type PhoneSkill,
} from "./phone-mentions";
import {
  mergeRateLimitBuckets,
  rateLimitBucketsFromMessage,
  visibleRateLimitRows,
  type PhoneRateLimitBucket,
  type PhoneRateLimitRow,
} from "./phone-usage";
import {
  accessModeAttempts,
  accessModeFromSettings,
  namesField,
  type PhoneAccessMode,
} from "./phone-access";
import { RpcRequestError } from "../codex/rpc";
import { asTrimmedString, firstString, isJsonObject, type JsonObject, type JsonValue } from "../core/json";
import { voiceFailureMessage, voiceTranscribeParams, type VoiceClip } from "./phone-voice";
import {
  readPairingCode,
  scanFailureMessage,
  type PairingCodeRead,
} from "./phone-scan";
import { nativePairingScanner, type PairingScanner } from "./phone-scanner";

/** The Mac uploads the clip, so this budget follows the bridge's own (175 s). */
export const VOICE_TRANSCRIBE_TIMEOUT_MS = 180_000;

/** `data.errorCode` on a bridge error, e.g. `auth_rejected`. */
function rpcErrorCode(error: RpcRequestError): string {
  const data = error.data;
  if (!isJsonObject(data)) return "";
  const code = data.errorCode;
  return typeof code === "string" ? code : "";
}
import {
  accountRows,
  normalizeThreadList,
  threadMessageLines,
  type ThreadMessageLine,
  type ThreadSummary,
} from "./state";

export interface PhoneUiSnapshot {
  state: PhoneConnectionState;
  displayName: string | null;
  relayUrl: string | null;
  sessionId: string | null;
  lastError: string | null;
  pairingPaste: string | null;
  /**
   * What the last scan of a pairing code reported, if anything: a mis-scan, a
   * refused camera. Kept apart from `lastError`, which is the connection's, so
   * a scan cannot read as a dropped link.
   */
  scanNotice: string | null;
}

/**
 * Per-task runtime choices the phone keeps for the next turn. They mirror the
 * iPhone app's composer: `fast` becomes Codex's `priority` service tier, and
 * plan mode is sent as `collaborationMode: { mode: "plan", settings }`.
 */
export interface PhoneTurnOptions {
  serviceTier: "default" | "fast";
  collaborationMode: "default" | "plan";
  model: string;
  effort: string;
}

export function defaultPhoneTurnOptions(): PhoneTurnOptions {
  return { serviceTier: "default", collaborationMode: "default", model: "", effort: "" };
}

/** Composer defaults the phone applies to tasks with no stored settings. */
export interface PhoneComposerDefaults {
  model: string;
  effort: string;
  serviceTier: "default" | "fast";
  accessMode: PhoneAccessMode;
}

export function isPhoneAccessMode(value: unknown): value is PhoneAccessMode {
  return value === "on-request" || value === "auto-review" || value === "full-access";
}

export function emptyComposerDefaults(): PhoneComposerDefaults {
  return { model: "", effort: "", serviceTier: "default", accessMode: "on-request" };
}

export interface PhoneConnectResult {
  ok: boolean;
  message: string;
}

export interface PhoneUiController {
  snapshot(): PhoneUiSnapshot;
  refresh(): void;
  /**
   * Resolves once the stored profile is in memory. The trusted-Mac list is read
   * from disk at construction, so the pair screen can render it before a connect.
   */
  ready(): Promise<void>;
  /** Pairs with a pasted payload, or reconnects to the remembered Mac. */
  connect(pairingText?: string): Promise<PhoneConnectResult>;
  /**
   * Reads the pairing code with the camera and answers what it turned out to
   * be. Pairing stays a separate step, so a mis-scan cannot replace a Mac this
   * phone already trusts.
   */
  scanPairingCode(): Promise<PairingCodeRead>;
  /**
   * Reads the pairing code out of a picture instead of the camera: a screenshot
   * of the Mac's screen pairs when the camera is refused or unusable.
   */
  readPairingImage(bytes: Uint8Array): Promise<PairingCodeRead>;
  disconnect(): void;
  /** Every Mac this phone trusts, in the order they were paired. */
  trustedMacs(): TrustedMacRecord[];
  /** The Mac the phone is driving right now, if any. */
  activeMacId(): string | null;
  /** Forgets one Mac; the active one is disconnected on the way out. */
  forgetMac(macDeviceId: string): Promise<void>;
  /**
   * Renames a Mac on this phone only: the nickname is stored beside the record
   * and never sent to the Mac. An empty name falls back to the Mac's own.
   */
  renameMac(macDeviceId: string, nickname: string | null): Promise<void>;
  /** Points the phone at another trusted Mac and connects to it. */
  switchToMac(macDeviceId: string): Promise<PhoneConnectResult>;
  listThreads(): Promise<ThreadSummary[]>;
  /** Server-archived tasks, so the archived screen is not an empty placeholder. */
  listArchivedThreads(): Promise<ThreadSummary[]>;
  openThread(threadId: string): Promise<ThreadMessageLine[]>;
  /** Structured view of one thread: kinds, plan steps, streaming, prompts. */
  threadModel(threadId: string): Promise<ThreadModel>;
  /** True while the Mac has an older page of this task's turns behind a cursor. */
  hasOlderTurns(threadId: string): boolean;
  /** Fetches one older page and returns how many rows it added. */
  loadOlderTurns(threadId: string): Promise<number>;
  /** Steering message for the running turn. */
  steerTurn(threadId: string, text: string, turnId?: string): Promise<void>;
  /** Model / effort / approval changes for one thread. */
  updateThreadSettings(
    threadId: string,
    settings: {
      model?: string;
      effort?: string | null;
      approvalPolicy?: string;
      sandboxPolicy?: string;
      serviceTier?: string | null;
      collaborationMode?: JsonValue;
    }
  ): Promise<JsonValue>;
  /** Case-insensitive task search over a previously loaded list. */
  searchThreads(query: string, threads: ThreadSummary[]): ThreadSummary[];
  /**
   * The sidebar's archive switch. The Mac owns the state, so the row leaves the
   * loaded list and `refreshThreads` re-reads the truth.
   */
  archiveThread(threadId: string, archived: boolean): Promise<void>;
  /** `thread/name/set`, so a task can be renamed from the phone. */
  renameThread(threadId: string, name: string): Promise<string>;
  /**
   * `thread/fork`; returns the new task's id and title when the Mac reports it.
   * `cwd` moves the fork into a new worktree, the way "Fork into new worktree" does.
   */
  forkThread(
    threadId: string,
    options?: { cwd?: string | null },
  ): Promise<{ threadId: string | null; title: string | null }>;
  /**
   * `thread/start`: a new task on the Mac in `cwd`. A brand-new chat takes the
   * runtime's own defaults, so no model is sent unless one is named.
   */
  startThread(options?: {
    cwd?: string;
    model?: string;
  }): Promise<{ threadId: string | null; title: string | null }>;
  /**
   * `project/quickLocations`: the folders the Mac offers as shortcuts. Empty on a
   * machine with none of them, and the picker then starts from the home folder.
   */
  quickFolders(): Promise<QuickFolder[]>;
  /**
   * `project/listDirectory`: the folders inside `path`, or the Mac's home folder
   * when none is named. `null` when the Mac could not read it.
   */
  browseFolders(path: string | null): Promise<FolderListing | null>;
  /** `project/createDirectory`: makes a folder and returns its path. */
  createFolder(parentPath: string, name: string): Promise<string>;
  /** The tasks the user pinned, in pin order; the sidebar keeps them together. */
  pinnedThreadIds(): string[];
  /** Pins or unpins a task and remembers the list on this phone. */
  togglePinnedThread(threadId: string): Promise<boolean>;
  /** `thread/compact/start`: the app-server compacts this task's context. */
  compactThread(threadId: string): Promise<void>;
  /** `review/start`: runs the reviewer inline in this task and returns its row text. */
  startReview(threadId: string, target: CodexReviewTarget): Promise<string>;
  /**
   * The last known context usage for a task, from `thread/tokenUsage/updated`.
   * The original app rings the composer with it instead of waiting for a read.
   */
  contextUsage(threadId: string): ContextUsage | null;
  /** `thread/contextWindow/read`, cached so a redraw does not ask again. */
  refreshContextUsage(threadId: string): Promise<ContextUsage | null>;
  /**
   * Follows a task so the bridge pushes bounded activity frames for it, and the
   * rows can say "running / needs approval" without re-reading a timeline.
   */
  followActivity(threadId: string): Promise<void>;
  unfollowActivity(threadId: string): Promise<void>;
  /** What the last pushed frame says about a task, or null when it is quiet. */
  activity(threadId: string): PhoneActivityEntry | null;
  /** Notifications received from the Mac while connected. */
  notificationFeed(): Array<{ method: string; summary: string }>;
  /**
   * The OpenCode model catalogue the Mac reports. Cached per connection, like
   * `modelOptions`, because it changes with what is installed rather than with
   * the task.
   */
  opencodeModels(force?: boolean): Promise<OpencodeModelOption[]>;
  /**
   * The models the Mac's `pi` CLI offers. The Mac starts a Pi child to answer,
   * so the phone asks once per session unless it forces a refresh.
   */
  piModels(force?: boolean): Promise<PiModelOption[]>;
  /** Starts a task on Pi; the bridge keys the runtime off `runtimeProvider`. */
  startPiThread(input: { cwd: string; modelId: string; effort?: string; title?: string }): Promise<string | null>;
  /**
   * Opens a task on OpenCode instead of Codex. The bridge needs the runtime
   * provider up front; there is no way to move an existing Codex task over.
   */
  startOpencodeThread(input: { cwd: string; modelId: string; variant?: string; title?: string }): Promise<string | null>;
  /** The Codex pet packages the Mac has, with their sprite sheets on request. */
  pets(includeData?: boolean): Promise<PetCatalogEntry[]>;
  openThreadModel(threadId: string): ThreadModel | null;
  /**
   * Called when the app returns to the front. A suspended socket can be dead
   * without any close event, so this reconnects now instead of waiting for the
   * backoff, then catches up on the tasks this phone has open. Returns whether
   * the phone ended up encrypted.
   */
  resumeAfterBackground(): Promise<boolean>;
  /**
   * Re-reads every task this phone has open. Notifications that arrived while the
   * link was down are gone, so a reconnected phone cannot trust its cached rows —
   * least of all whether a turn is still running and Stop should be showing.
   * Returns the ids it could not refresh.
   */
  recoverOpenThreads(): Promise<string[]>;
  /**
   * Called when the app comes back to the front. The socket can die while the
   * process is suspended without an event, so a link that is not encrypted is
   * rebuilt now instead of waiting for the backoff timer. True when it had to be.
   */
  sendPrompt(threadId: string, text: string): Promise<string | null>;
  /** Sends a prompt with local image attachments (base64) as `turn/start` input parts. */
  sendPromptWithImages(
    threadId: string,
    text: string,
    images: Array<{ mimeType: string; dataBase64: string; name?: string }>,
    mentions?: PhoneMentionSelection
  ): Promise<string | null>;
  /** Fast/plan/model/effort the next `turn/start` from this phone carries. */
  turnOptions(threadId: string): PhoneTurnOptions;
  /**
   * Defaults the composer starts from on a task that has no stored settings,
   * the way the iPhone's "Composer Defaults" settings are applied.
   */
  composerDefaults(): PhoneComposerDefaults;
  /** Version, host and transport of the Mac this phone is paired with. */
  bridgeInfo(): Promise<PhoneBridgeInfo>;
  /** Everything the Mac's shell has printed so far, escape-free. */
  terminalOutput(): string;
  /** Whether the Mac still has a shell for this phone. */
  terminalRunning(): boolean;
  /** One line summarising the shell, for the card header. */
  terminalStatus(): string;
  /** Opens a shell on the Mac; a second call is a no-op. */
  startTerminal(): Promise<void>;
  /** Sends one command line, with the carriage return the shell expects. */
  sendTerminalCommand(text: string): Promise<void>;
  /** Closes the Mac's shell and keeps what it already printed. */
  stopTerminal(): Promise<void>;
  /** Forgets the buffered output without touching the shell. */
  clearTerminal(): void;
  /** Text size and message-row tint for the timeline. */
  appearance(): PhoneAppearance;
  /** Saves the appearance; the timeline re-renders from it. */
  setAppearance(patch: Partial<PhoneAppearance>): Promise<PhoneAppearance>;
  /** Whether a finished turn may raise a system alert; on by default. */
  alertsEnabled(): boolean;
  /** Turns completion alerts on or off; the Mac is told on the next register. */
  setAlertsEnabled(enabled: boolean): Promise<boolean>;
  composerDefaults(): PhoneComposerDefaults;
  setComposerDefaults(patch: Partial<PhoneComposerDefaults>): Promise<PhoneComposerDefaults>;
  /** The runtime permission mode the Mac will use for this task. */
  accessMode(threadId: string): PhoneAccessMode;
  /**
   * Sends a permission change to the Mac, retrying the older parameter
   * spellings when the Mac rejects a field it does not know.
   */
  setAccessMode(threadId: string, mode: PhoneAccessMode): Promise<PhoneAccessMode>;
  /** Merges a subset of the turn options and returns the whole set. */
  setTurnOptions(threadId: string, patch: Partial<PhoneTurnOptions>): PhoneTurnOptions;
  /**
   * Applies the settings the bridge stores for a task (`runtimeSettings` on the
   * thread row, or a `remodex/runtimeSettings/updated` notification) so the
   * composer opens with what the Mac will actually use.
   */
  applyThreadRuntimeSettings(threadId: string, settings: JsonValue): PhoneTurnOptions;
  /** Answers a `tool/requestUserInput` / `item/tool/requestUserInput` prompt. */
  answerUserInput(
    threadId: string,
    requestId: string,
    answer: string,
    questionId?: string
  ): Promise<void>;
  /** Records an approval decision for an auto-approval review item. */
  resolveApproval(threadId: string, requestId: string, decision: "approve" | "deny"): Promise<void>;
  /** Server-initiated requests (approvals, prompts) still awaiting an answer. */
  pendingRequests(): Array<{ id: string; method: string; params: JsonValue }>;
  /** The live `model/list` catalog, so the picker matches this Mac's runtime. */
  modelOptions(force?: boolean): Promise<PhoneModelOption[]>;
  /**
   * `skills/list` for a set of working directories, merged with the global list
   * the same way the original app does so personal skills stay discoverable.
   */
  skills(cwds?: string[], forceReload?: boolean): Promise<PhoneSkill[]>;
  /** `plugin/list`, narrowed to the plugins that can be mentioned. */
  plugins(cwds?: string[], forceReload?: boolean): Promise<PhonePlugin[]>;
  /**
   * `fuzzyFileSearch` for the composer's `@` panel. The original asks the Mac
   * for paths under the task's checkout, so the phone never walks the disk.
   */
  fileMatches(roots: string[], query: string, cancellationToken?: string | null): Promise<PhoneFileMatch[]>;
  /**
   * Preview and apply a reverse patch for a turn's diff. The bridge does the
   * git work; the phone only decides which diff and asks twice.
   */
  /**
   * Opens a file the turn touched. The second call for an unchanged file sends
   * the memo and gets `notModified` back instead of the body again.
   */
  readWorkspaceFile(
    path: string,
    cwd: string,
    memo?: { ifByteLength: number; ifMtimeMs?: number }
  ): Promise<PhoneFilePreview | null>;
  /** Opens an image the turn touched, downscaled by the Mac for the timeline. */
  readWorkspaceImage(
    path: string,
    cwd: string,
    memo?: { ifByteLength: number; ifMtimeMs?: number; ifPreviewMaxPixelDimension?: number }
  ): Promise<PhoneImagePreview | null>;
  revertPreview(cwd: string, forwardPatch: string): Promise<PhoneRevertPreview>;
  revertApply(cwd: string, forwardPatch: string): Promise<PhoneRevertResult>;
  /**
   * Whether this runtime advertises plan mode (`collaborationMode/list`). The
   * original probes it after the socket is usable and keeps trying regardless,
   * so a false answer is a hint, not a hard block.
   */
  planModeSupported(force?: boolean): Promise<boolean>;
  /** The repo's git state for a task's folder (`git/status`). */
  gitStatus(cwd: string): Promise<PhoneGitStatus | null>;
  /**
   * Runs one toolbar action. Stacked actions subscribe to
   * `git/stackedAction/progress` through `onGitProgress` for the duration.
   */
  runGitAction(
    cwd: string,
    kind: TurnGitActionKind,
    options?: {
      message?: string;
      model?: string;
      baseBranch?: string;
      featureBranch?: boolean;
      onProgress?: (progress: GitProgress) => void;
    }
  ): Promise<JsonValue>;
  /** Any bridge method the phone acts on directly (goals, desktop handoff, git, pets). */
  request(method: string, params?: JsonValue): Promise<JsonValue>;
  /**
   * `voice/transcribe`, with the provider's own budget. The Mac uploads the
   * clip to ChatGPT, so the phone's default request timeout is too short.
   */
  transcribeVoice(audioBase64: string, clip: VoiceClip): Promise<string>;
  /** Fires whenever a server request arrives or is answered, so the UI can re-render. */
  onPendingChange(handler: () => void): void;
  /**
   * Every notification the Mac pushes, for surfaces that must act on one
   * immediately (a completion alert, a badge). Returns the unsubscribe.
   */
  onNotification(handler: (method: string, params: JsonObject) => void): () => void;
  /** Prompts typed while a turn was running, drained by the next send. */
  queuedPrompts(threadId: string): string[];
  /** Takes a queued prompt back out of the queue, for editing or steering. */
  takeQueuedPrompt(threadId: string, index: number): string | null;
  /** Drops a queued prompt the user no longer wants sent. */
  dropQueuedPrompt(threadId: string, index: number): void;
  interruptTurn(threadId: string, turnId?: string): Promise<void>;
  accountLines(): Promise<Array<{ label: string; value: string }>>;
  /** Sign-in problems reported by `account/login/completed`, newest first. */
  lastAccountAlerts(): string[];
  /** Bumped whenever the Mac reports an account change worth re-reading. */
  accountRevision(): number;
  /**
   * `account/login/start`: reuses the login still in flight, otherwise asks the
   * Mac for a new one. Returns the sign-in URL the phone can open itself.
   */
  startGptLogin(): Promise<GptLoginStart>;
  /** Starts (or resumes) the login, then asks the Mac to open its browser. */
  startGptLoginOnMac(): Promise<GptLoginStart>;
  /** `account/login/cancel`, plus forgetting the local login state. */
  cancelGptLogin(): Promise<void>;
  /**
   * Takes the browser's call-back (`phodex://auth/gpt/callback?code=…`) and
   * sends it to Codex as `account/login/complete`.
   */
  completeGptLogin(callbackUrl: string): Promise<void>;
  /**
   * Routes a link the system opened the app with: a sign-in call-back completes
   * the login (true), anything else is left to the task deep-link handler.
   */
  receiveGptLoginCallback(url: string): Promise<boolean>;
  /** The login this phone started, still valid for its own deadline. */
  pendingGptLogin(): PendingGptLogin | null;
  /** The call-back captured for that login, valid for ten minutes. */
  pendingGptLoginCallback(): GptLoginCallback | null;
  /** A thread the runtime replaced (`thread/replaced`), once, so the screen re-reads it. */
  takeReplacedThread(): string | null;
  /**
   * Requests `account/rateLimits/read` and, if the runtime rejects the params
   * shape, retries with `{}` the way the original app does.
   */
  rateLimits(): Promise<PhoneRateLimitRow[]>;
  /** The rows already received, without another round trip. */
  lastRateLimits(): PhoneRateLimitRow[];
  /** The goal the Mac has stored for a task (`thread/goal/get`), if any. */
  threadGoal(threadId: string): Promise<PhoneThreadGoal | null>;
  /** The goal this phone last saw for a task, from a reply or a notification. */
  lastThreadGoal(threadId: string): PhoneThreadGoal | null;
  /** `thread/goal/set`; omitted fields keep the server's value. */
  setThreadGoal(threadId: string, update: PhoneGoalUpdate): Promise<PhoneThreadGoal>;
  /** `thread/goal/clear`; true when the server actually deleted a goal. */
  clearThreadGoal(threadId: string): Promise<boolean>;
  /**
   * `thread/approveGuardianDeniedAction` with the one-shot event this session
   * holds. Throws with the reason when the retry is no longer available.
   */
  approveGuardianRetry(threadId: string, reviewId: string): Promise<void>;
  /** The review row the phone holds for a task, if the Mac reported one. */
  guardianReview(threadId: string, reviewId: string): GuardianReview | null;
  onStateChange(handler: (snapshot: PhoneUiSnapshot) => void): void;
  profileRecord(): PhoneProfile;
  stop(): void;
}

/** The stored settings on a `thread/read` reply, when the row carries them. */
function threadRuntimeSettings(value: JsonValue): JsonValue | null {
  if (!isJsonObject(value)) return null;
  const thread = isJsonObject(value.thread) ? value.thread : value;
  return isJsonObject(thread.runtimeSettings) ? thread.runtimeSettings : null;
}

export interface PhoneUiControllerOptions {
  profile?: PhoneProfile;
  store?: PhoneProfileStore;
  connector: RelayConnector;
  post: HttpPost;
  /** The camera, when this host has one; tests answer without it. */
  scanner?: PairingScanner;
  now?: () => number;
  reconnect?: boolean;
}

function emptySnapshot(): PhoneUiSnapshot {
  return {
    state: "idle",
    displayName: null,
    relayUrl: null,
    sessionId: null,
    lastError: null,
    pairingPaste: null,
    scanNotice: null,
  };
}

/** Builds a fresh profile (new phone device identity) when none is stored. */
export async function createPhoneProfile(store: PhoneProfileStore): Promise<PhoneProfile> {
  const existing = await store.load();
  if (existing) return existing;
  const generated = await generateDeviceIdentity();
  const profile: PhoneProfile = {
    phoneDeviceId: generated.identity.deviceId,
    stored: generated.stored,
  };
  await store.save(profile);
  return profile;
}

export function createPhoneController(config: PhoneUiControllerOptions): PhoneUiController {
  const now = config.now ?? (() => Date.now());
  const scanner = config.scanner ?? nativePairingScanner();
  const store = config.store ?? createMemoryProfileStore(config.profile ?? null);
  let profile: PhoneProfile = config.profile ?? {
    phoneDeviceId: "",
    stored: { kind: "identity", x: "", d: "" },
  };
  let identity: IdentityWithKey | null = null;
  let session: PhoneSession | null = null;
  let snapshot: PhoneUiSnapshot = emptySnapshot();
  const models = new Map<string, ThreadModel>();
  const queued = new Map<string, string[]>();
  // Goals persist on the Mac; this map is only the phone's mirror of the last
  // answer, so the chip renders before the next round trip.
  const goalsByThread = new Map<string, PhoneThreadGoal>();
  const turnOptionsByThread = new Map<string, PhoneTurnOptions>();
  const accessModeByThread = new Map<string, PhoneAccessMode>();
  // Tasks the Mac archived or deleted while this phone was listening; the row
  // stays out of the list until a refresh says otherwise.
  const hiddenThreadIds = new Set<string>();
  // Pinned tasks are a phone-side preference, kept next to the trusted Mac so a
  // relaunch restores the same sidebar sections.
  const pinnedIds: string[] = [...(profile.pinnedThreadIds ?? [])];
  // The trusted Macs live in the profile, which is read once at construction so
  // the pair screen can list them before anything connects.
  const profileHydration: Promise<void> = (async () => {
    const stored = await store.load().catch(() => null);
    // An empty device id means nothing has claimed the profile yet; a profile
    // passed in (or already created by a connect) always wins over the store.
    if (!stored || profile.phoneDeviceId) return;
    profile = stored;
    pinnedIds.length = 0;
    pinnedIds.push(...(stored.pinnedThreadIds ?? []));
    publish();
  })();
  // `model/list` runs once per connection; the catalog changes with the account,
  // not with the task, and the picker can force a refresh.
  let modelCatalog: PhoneModelOption[] = [];
  // OpenCode's catalogue is cached the same way: re-reading it starts or touches
  // the Mac's `opencode serve`, so it is read on demand and never on a timer.
  let opencodeCatalog: OpencodeModelOption[] = [];
  // Pi's catalog comes from a live `pi` child, so it is also read on demand.
  let piCatalog: PiModelOption[] = [];
  /** `null` until `collaborationMode/list` has answered once. */
  let planSupport: boolean | null = null;
  // Older turns are paged newest-first; the cursor per task lives only as long
  // as this connection, because the runtime issues it per read.
  const turnCursors = new Map<string, string>();
  /** `null` until `thread/turns/list` has answered (or been refused) once. */
  let turnPaginationSupport: boolean | null = null;
  const terminalBuffer = createTerminalBuffer();
  let terminalRunning = false;
  const accountAlerts: string[] = [];
  // The ChatGPT sign-in this phone is driving: the login Codex started and the
  // browser call-back once it comes back. Both settle together.
  let pendingLogin: PendingGptLogin | null = null;
  let pendingCallback: GptLoginCallback | null = null;
  const replacedThreads = new Set<string>();
  // Activity frames are per-follow and bounded, so a long task list stays cheap.
  const activityMirror = createActivityMirror();
  const followedThreads = new Set<string>();
  // Context usage arrives as a notification, so it lives beside the session
  // rather than in a component that may not be mounted yet.
  const contextUsageByThread = new Map<string, ContextUsage>();
  // Retry tokens live only as long as this session does; a reconnect invalidates
  // every one of them, which is why they are never persisted.
  const guardianTokens = new GuardianRetryTokens();
  let accountVersion = 0;
  // Last model this phone saw for a task, so plan mode can inherit it.
  const lastModelByThread = new Map<string, string>();
  const feed: Array<{ method: string; summary: string }> = [];
  // Rate-limit buckets arrive both as a reply to our own read and as realtime
  // updates; both land in the same merged set.
  let rateLimits: PhoneRateLimitBucket[] = [];
  const pendingHandlers: Array<() => void> = [];
  /** Re-subscribes every followed thread after a gap or a reconnect. */
  async function loadThreadModel(threadId: string): Promise<ThreadModel> {
    const current = requireSession("Opening the task");
    const model = getModel(threadId);
    const paged = await hydrateThreadHistory(current, threadId, model);
    // Older runtimes keep one read for metadata and history together.
    const value = paged ? paged : ((await current.readThread(threadId)) as JsonValue);
    if (paged === null) model.applyThreadRead(value);
    // The row carries what the Mac will actually use on the next turn, so the
    // composer opens on those values instead of the previous switch state.
    const stored = threadRuntimeSettings(value);
    if (stored) applyRuntimeSettings(threadId, stored);
    return model;
  }

  async function resumeAfterBackground(): Promise<boolean> {
    if (!session) return false;
    // A live link is left alone: reconnecting on every foreground would churn
    // the session for nothing.
    if (session.state() === "encrypted") return false;
    const reconnected = await session.resumeNow();
    if (reconnected) await recoverOpenThreads().catch(() => undefined);
    publish();
    return reconnected;
  }

  async function recoverOpenThreads(): Promise<string[]> {
    if (!session || session.state() !== "encrypted") return [];
    const open = [...models.keys()];
    const failed: string[] = [];
    for (const threadId of open) {
      try {
        await loadThreadModel(threadId);
      } catch {
        failed.push(threadId);
      }
    }
    if (open.length) publish();
    return failed;
  }

  async function resyncActivity(): Promise<void> {
    const live = session;
    if (!live || snapshot.state !== "encrypted") return;
    activityMirror.reset();
    for (const threadId of followedThreads) {
      try {
        await live.rpc.request("remodex/activity/subscribe", { threadId } as unknown as JsonValue);
      } catch {
        // A task the Mac has since forgotten simply stops reporting.
      }
    }
  }

  function getModel(threadId: string): ThreadModel {
    const existing = models.get(threadId);
    if (existing) return existing;
    const created = createThreadModel(threadId, now);
    models.set(threadId, created);
    return created;
  }
  function composerDefaults(): PhoneComposerDefaults {
    const stored = profile.composerDefaults;
    const base = emptyComposerDefaults();
    if (!stored) return base;
    return {
      model: typeof stored.model === "string" ? stored.model : base.model,
      effort: typeof stored.effort === "string" ? stored.effort : base.effort,
      serviceTier: stored.serviceTier === "fast" ? "fast" : "default",
      accessMode: isPhoneAccessMode(stored.accessMode) ? stored.accessMode : base.accessMode,
    };
  }
  /**
   * A task keeps whatever the Mac reported for it; a task the phone has never
   * touched starts from the composer defaults instead of blank options.
   */
  function turnOptionsFor(threadId: string): PhoneTurnOptions {
    const defaults = composerDefaults();
    const stored = turnOptionsByThread.get(threadId);
    return {
      serviceTier: stored?.serviceTier ?? defaults.serviceTier,
      collaborationMode: stored?.collaborationMode ?? "default",
      model: stored?.model ?? defaults.model,
      effort: stored?.effort ?? defaults.effort,
    };
  }

  function accessModeFor(threadId: string): PhoneAccessMode {
    return accessModeByThread.get(threadId) ?? composerDefaults().accessMode;
  }

  async function bridgeInfo(): Promise<PhoneBridgeInfo> {
    const current = requireSession("Reading the bridge version");
    return bridgeInfoFrom((await current.accountStatus()) as unknown);
  }

  function terminalOutput(): string {
    return terminalBuffer.text();
  }

  function terminalStatus(): string {
    const text = terminalBuffer.text();
    const lines = text ? text.split("\n").length : 0;
    return terminalStatusLine(terminalRunning, terminalBuffer.received(), lines);
  }

  async function startTerminal(): Promise<void> {
    const current = requireSession("Opening the terminal");
    if (terminalRunning) return;
    await current.rpc.request("terminal/start", {});
    terminalRunning = true;
    publish();
  }

  async function sendTerminalCommand(text: string): Promise<void> {
    const current = requireSession("Sending a command");
    const data = terminalInput(text);
    if (!data.trim()) return;
    if (!terminalRunning) await startTerminal();
    await current.rpc.request("terminal/write", { data });
    publish();
  }

  async function stopTerminal(): Promise<void> {
    const current = requireSession("Closing the terminal");
    await current.rpc.request("terminal/stop", {});
    terminalRunning = false;
    publish();
  }

  function clearTerminal(): void {
    terminalBuffer.clear();
    publish();
  }

  function appearance(): PhoneAppearance {
    return normalizeAppearance(profile.appearance);
  }

  async function setAppearance(patch: Partial<PhoneAppearance>): Promise<PhoneAppearance> {
    await profileHydration;
    const next = normalizeAppearance({ ...appearance(), ...patch });
    profile = { ...profile, appearance: next };
    await store.save(profile).catch(() => undefined);
    publish();
    return next;
  }

  function alertsEnabled(): boolean {
    return profile.alertsEnabled !== false;
  }

  async function setAlertsEnabled(enabled: boolean): Promise<boolean> {
    await profileHydration;
    profile = { ...profile, alertsEnabled: enabled };
    await store.save(profile).catch(() => undefined);
    publish();
    return enabled;
  }

  /** Saves the defaults new tasks start from; unfinished tasks are untouched. */
  async function setComposerDefaults(
    patch: Partial<PhoneComposerDefaults>
  ): Promise<PhoneComposerDefaults> {
    await profileHydration;
    const next: PhoneComposerDefaults = { ...composerDefaults() };
    if (typeof patch.model === "string") next.model = patch.model.trim();
    if (typeof patch.effort === "string") next.effort = patch.effort.trim();
    if (patch.serviceTier === "fast" || patch.serviceTier === "default") {
      next.serviceTier = patch.serviceTier;
    }
    if (isPhoneAccessMode(patch.accessMode)) {
      next.accessMode = patch.accessMode;
    }
    profile = { ...profile, composerDefaults: next };
    await store.save(profile).catch(() => undefined);
    publish();
    return { ...next };
  }

  /**
   * Builds the `turn/start` fields the original iPhone app sends: the legacy
   * top-level `model`/`effort`, `serviceTier` only when Fast is on, and
   * `collaborationMode` only in plan mode (with the model it plans for).
   */
  function turnStartExtra(threadId: string): JsonObject | undefined {
    const options = turnOptionsFor(threadId);
    const model = options.model.trim() || (lastModelByThread.get(threadId) ?? "");
    if (model) lastModelByThread.set(threadId, model);
    const effort = options.effort.trim();
    const extra: JsonObject = {};
    if (model) extra.model = model;
    if (effort) extra.effort = effort;
    if (options.serviceTier === "fast") extra.serviceTier = "priority";
    if (options.collaborationMode === "plan") {
      if (!model) {
        throw new Error("Plan mode needs a model — pick one for this task first.");
      }
      const settings: JsonObject = { model };
      settings.reasoning_effort = effort || null;
      extra.collaborationMode = { mode: "plan", settings };
    }
    return Object.keys(extra).length ? extra : undefined;
  }

  /**
   * Folds the Mac's stored settings for a task into the composer's options:
   * `runtimeSettings` on a thread row and the `remodex/runtimeSettings/updated`
   * notification carry the same shape.
   */
  function applyRuntimeSettings(threadId: string, settings: JsonValue): PhoneTurnOptions {
    const record = isJsonObject(settings) ? settings : null;
    if (!record) return turnOptionsFor(threadId);
    const nested = isJsonObject(record.collaborationMode)
      && isJsonObject(record.collaborationMode.settings)
      ? record.collaborationMode.settings
      : null;
    // The bridge reports `priority` as `fast` on rows but stores `priority`, so
    // both spellings mean Fast here.
    const model = asTrimmedString(record.model)
      || (nested ? asTrimmedString(nested.model) : "")
      || "";
    const effort = asTrimmedString(record.effort)
      || asTrimmedString(record.reasoningEffort)
      || (nested ? asTrimmedString(nested.reasoning_effort) : "")
      || "";
    const tier = asTrimmedString(record.serviceTier) || asTrimmedString(record.tier);
    const mode = isJsonObject(record.collaborationMode)
      ? asTrimmedString(record.collaborationMode.mode)
      : undefined;
    const next: PhoneTurnOptions = {
      ...turnOptionsFor(threadId),
      serviceTier: tier === "priority" || tier === "fast" ? "fast" : "default",
      collaborationMode: mode === "plan" ? "plan" : "default",
    };
    if (model) next.model = model;
    if (effort) next.effort = effort;
    if (model) lastModelByThread.set(threadId, model);
    turnOptionsByThread.set(threadId, next);
    return { ...next };
  }

  // Extra notification listeners: a running Git action watches its own
  // progress events without making every consumer see them.
  let notificationWatchers: Array<(method: string, params: JsonObject) => void> = [];

  function watchNotification(handler: (method: string, params: JsonObject) => void): () => void {
    notificationWatchers = [...notificationWatchers, handler];
    return () => {
      notificationWatchers = notificationWatchers.filter((entry) => entry !== handler);
    };
  }

  function noteNotification(method: string, params: JsonObject): void {
    const threadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
    // Archive and delete arrive as notifications, not only as the answer to this
    // phone's own request, so the list honours them either way.
    if (threadId && (method === "thread/archived" || method === "thread/deleted")) {
      hiddenThreadIds.add(threadId);
      queued.delete(threadId);
    } else if (threadId && method === "thread/unarchived") {
      hiddenThreadIds.delete(threadId);
    }
    if (method === "thread/tokenUsage/updated") {
      const update = contextUsageFromNotification(params);
      if (update) {
        contextUsageByThread.set(
          update.threadId,
          mergeContextUsage(contextUsageByThread.get(update.threadId), update.usage) ?? update.usage,
        );
      }
    }
    if (method === TERMINAL_OUTPUT_METHOD && typeof params.data === "string") {
      // Output can outrun the reply to terminal/start, so any chunk proves it.
      terminalBuffer.append(params.data);
      terminalRunning = true;
    }
    if (method === "account/login/completed") {
      // A failed sign-in is the one account event worth interrupting for; a
      // success only needs a re-read, which the revision counter triggers.
      const success = params.success === true;
      const completedId = asTrimmedString(params.loginId) || asTrimmedString(params.login_id);
      // Codex names the login that finished; a different one is not ours to drop.
      const ours = !completedId || !pendingLogin || completedId === pendingLogin.loginId;
      if (!success && ours) {
        const message = asTrimmedString(params.error) || asTrimmedString(params.message) || "ChatGPT sign-in did not complete.";
        accountAlerts.unshift(message);
        if (accountAlerts.length > 5) accountAlerts.pop();
      } else {
        accountAlerts.length = 0;
      }
      // Only the login that finished is dropped; another phone's flow stays put.
      if (ours && pendingLogin) {
        pendingLogin = null;
        pendingCallback = null;
        void persistLoginState();
      }
      accountVersion += 1;
    }
    if (method === "account/updated") {
      // The account changed underneath a sign-in in flight, so its id is stale.
      if (pendingLogin) {
        pendingLogin = null;
        pendingCallback = null;
        void persistLoginState();
      }
      accountVersion += 1;
    }
    if (method === "remodex/activity/updated") {
      // Either an incremental frame or the snapshot that answers a resubscribe.
      const result = activityMirror.ingest(params);
      if (result.resync) void resyncActivity();
    }
    if (method === "account/rateLimits/updated") {
      const buckets = rateLimitBucketsFromMessage(params);
      if (buckets.length > 0) rateLimits = mergeRateLimitBuckets(rateLimits, buckets);
    }
    if (threadId && (method === "thread/goal/updated" || method === "thread/goal/cleared")) {
      // The persisted goal is authoritative: a set from the Mac (or another
      // phone) replaces this mirror, and a clear drops the chip.
      const goal = method === "thread/goal/cleared" ? null : goalFromReply(params);
      if (goal) goalsByThread.set(goal.threadId, goal);
      else goalsByThread.delete(threadId);
    }
    if (method === "item/autoApprovalReview") {
      // A live review earns a one-shot retry token; a replay of an old one does
      // not, so a reconnected phone never offers an approval it cannot send.
      const review = guardianReviewFrom(params);
      if (review && review.status === "denied") {
        guardianTokens.store(review, params.remodexReplayedEvent === true);
      }
    }
    if (threadId) {
      const model = getModel(threadId);
      model.applyNotification(method, params);
      if (method === "remodex/runtimeSettings/updated") {
        // A desktop-side settings change lands mid-conversation; keep the
        // composer's switches honest about what the next turn will send.
        const stored = isJsonObject(params.runtimeSettings) ? params.runtimeSettings : null;
        if (stored) applyRuntimeSettings(threadId, stored);
      }
      if (model.takeReplaced()) {
        // The runtime re-keyed this thread, so the rows this phone holds describe
        // a thread that no longer exists; the open screen re-reads instead.
        replacedThreads.add(threadId);
      }
    }
    const summary =
      method === "turn/completed"
        ? "Turn finished"
        : method === "turn/failed"
          ? "Turn failed"
          : method === "item/started"
            ? "Codex started an action"
            : method === "item/completed"
              ? "Action finished"
              : method === "remodex/runtimeSettings/updated"
                ? "Task settings updated"
                : method === "thread/archived"
                  ? "Task archived on the Mac"
                  : method === "thread/deleted"
                    ? "Task deleted on the Mac"
                    : method === "thread/unarchived"
                      ? "Task restored on the Mac"
                      : method === "remodex/terminal/output"
                        ? (typeof params.data === "string" ? params.data.trimEnd() : "")
                        : method === "account/rateLimits/updated"
                          ? "Usage limits updated"
                          : method === "account/login/completed"
                            ? (params.success === true ? "Signed in on the Mac" : "Sign-in failed on the Mac")
                            : method === "account/updated"
                              ? "Account updated on the Mac"
                              : method === "thread/goal/updated"
                            ? "Task goal updated"
                            : method === "thread/goal/cleared"
                              ? "Task goal cleared"
                              : method === "item/autoApprovalReview"
                                ? "Approval reviewed"
                                : method;
    feed.unshift({ method, summary });
    if (feed.length > 50) feed.pop();
    if ((method === "turn/completed" || method === "turn/failed") && threadId) {
      void drainQueue(threadId);
    }
  }

  /**
   * Follow-up prompts typed while a turn was running are sent as soon as that turn
   * settles, so the phone never reports a prompt as sent when it is still queued.
   */
  async function drainQueue(threadId: string): Promise<void> {
    const list = queued.get(threadId);
    if (!list || !list.length) return;
    const next = list.shift();
    if (!list.length) queued.delete(threadId);
    else queued.set(threadId, list);
    if (!next || !session) return;
    try {
      await session.startTurn(threadId, next, turnStartExtra(threadId));
    } catch (error) {
      const list2 = queued.get(threadId) ?? [];
      list2.unshift(next);
      queued.set(threadId, list2);
      feed.unshift({ method: "turn/start", summary: error instanceof Error ? error.message : String(error) });
    }
  }

  const handlers: ((snapshot: PhoneUiSnapshot) => void)[] = [];

  function publish(): void {
    snapshot = session
      ? {
          state: session.state(),
          displayName: session.displayName() ?? (profile.trustedMac ? trustedMacName(profile.trustedMac) : null),
          relayUrl: session.relayUrl(),
          sessionId: session.sessionId(),
          lastError: session.lastError(),
          pairingPaste: null,
          scanNotice: snapshot.scanNotice,
        }
      : {
          ...emptySnapshot(),
          // The nickname the user set on this phone wins over the Mac's own name.
          displayName: profile.trustedMac ? trustedMacName(profile.trustedMac) : null,
          lastError: snapshot.lastError,
          scanNotice: snapshot.scanNotice,
        };
    for (const handler of handlers) handler(snapshot);
  }

  async function ensureIdentity(): Promise<IdentityWithKey> {
    if (identity) return identity;
    await profileHydration;
    if (!profile.phoneDeviceId || !profile.stored.x) {
      profile = await createPhoneProfile(store);
    }
    identity = await importIdentity(profile.stored, profile.phoneDeviceId);
    return identity;
  }

  /** Drops a pin without writing the profile when the task was not pinned. */
  async function forgetPin(threadId: string): Promise<void> {
    const index = pinnedIds.indexOf(threadId);
    if (index < 0) return;
    pinnedIds.splice(index, 1);
    profile = { ...profile, pinnedThreadIds: [...pinnedIds] };
    await store.save(profile).catch(() => undefined);
  }

  async function rememberMac(pairing: PairingPayload): Promise<void> {
    const active = activeTrustedMac(profile);
    // A different Mac starts its own sign-in, so the old one's is not resumed.
    if (active && active.macDeviceId !== pairing.macDeviceId) {
      pendingLogin = null;
      pendingCallback = null;
    }
    // A nickname the user set on this phone survives re-pairing the same Mac.
    const known = trustedMacsOf(profile).find((entry) => entry.macDeviceId === pairing.macDeviceId);
    const record: TrustedMacRecord = {
      macDeviceId: pairing.macDeviceId,
      relayUrl: pairing.relay,
      displayName: pairing.displayName ?? "Mac",
      ...(known?.nickname ? { nickname: known.nickname } : {}),
    };
    // Pairing again with a known Mac updates its row instead of duplicating it.
    const others = trustedMacsOf(profile).filter(
      (entry) => entry.macDeviceId !== pairing.macDeviceId,
    );
    profile = {
      ...profile,
      trustedMac: record,
      trustedMacs: [record, ...others],
      activeMacId: record.macDeviceId,
    };
    await store.save(profile).catch(() => undefined);
  }

  /** Forgets one Mac, disconnecting first when it is the one in use. */
  async function forgetMac(macDeviceId: string): Promise<void> {
    const macs = trustedMacsOf(profile);
    const remaining = macs.filter((entry) => entry.macDeviceId !== macDeviceId);
    const wasActive = (profile.activeMacId ?? profile.trustedMac?.macDeviceId) === macDeviceId;
    if (wasActive) {
      if (session) session.stop();
      session = null;
      pendingLogin = null;
      pendingCallback = null;
      accountAlerts.length = 0;
    }
    const next = remaining[0];
    profile = {
      ...profile,
      trustedMacs: remaining,
      trustedMac: next,
      activeMacId: next?.macDeviceId,
      ...(wasActive ? { pendingLogin: undefined, pendingLoginCallback: undefined } : {}),
    };
    await store.save(profile).catch(() => undefined);
    publish();
  }

  /** Renames a trusted Mac; an empty name clears the nickname. */
  async function renameMac(macDeviceId: string, nickname: string | null): Promise<void> {
    const macs = trustedMacsOf(profile);
    if (!macs.some((entry) => entry.macDeviceId === macDeviceId)) return;
    const renamed = renameTrustedMac(macs, macDeviceId, nickname);
    const activeId = profile.activeMacId ?? profile.trustedMac?.macDeviceId;
    const nextActive = renamed.find((entry) => entry.macDeviceId === activeId) ?? renamed[0];
    profile = {
      ...profile,
      trustedMacs: renamed,
      trustedMac: nextActive,
      activeMacId: nextActive?.macDeviceId,
    };
    await store.save(profile).catch(() => undefined);
    publish();
  }

  /** Switches the trusted Mac the phone drives, then connects to it. */
  async function switchToMac(macDeviceId: string): Promise<PhoneConnectResult> {
    const macs = trustedMacsOf(profile);
    const target = macs.find((entry) => entry.macDeviceId === macDeviceId);
    if (!target) {
      return { ok: false, message: "That Mac is not paired with this phone anymore." };
    }
    if (session) session.stop();
    session = null;
    pendingLogin = null;
    pendingCallback = null;
    profile = {
      ...profile,
      trustedMac: target,
      trustedMacs: macs,
      activeMacId: target.macDeviceId,
      pendingLogin: undefined,
      pendingLoginCallback: undefined,
    };
    await store.save(profile).catch(() => undefined);
    return await connect();
  }

  /**
   * The login state is per Mac, so it is written next to the trusted-Mac record
   * and dropped when the phone pairs with a different one.
   */
  async function persistLoginState(): Promise<void> {
    const macDeviceId = profile.trustedMac?.macDeviceId ?? "";
    const login = currentLogin(pendingLogin, now());
    profile = {
      ...profile,
      ...(login && macDeviceId
        ? {
            pendingLogin: {
              macDeviceId,
              loginId: login.loginId,
              authUrl: login.authUrl,
              startedAt: login.startedAt,
              expiresAt: login.expiresAt,
            },
          }
        : { pendingLogin: undefined }),
      ...(pendingCallback && macDeviceId
        ? {
            pendingLoginCallback: {
              macDeviceId,
              loginId: pendingCallback.loginId,
              callbackUrl: pendingCallback.callbackUrl,
              createdAt: pendingCallback.createdAt,
            },
          }
        : { pendingLoginCallback: undefined }),
    };
    await store.save(profile).catch(() => undefined);
  }

  /** Restores a sign-in that was still valid when the phone last stopped. */
  function restoreLoginState(): void {
    const macDeviceId = profile.trustedMac?.macDeviceId ?? "";
    const stored = profile.pendingLogin;
    if (stored && macDeviceId && stored.macDeviceId === macDeviceId) {
      pendingLogin = currentLogin(
        {
          loginId: stored.loginId,
          authUrl: stored.authUrl,
          startedAt: stored.startedAt,
          expiresAt: stored.expiresAt,
        },
        now()
      );
    }
    const callback = profile.pendingLoginCallback;
    if (callback && macDeviceId && callback.macDeviceId === macDeviceId) {
      pendingCallback = currentCallback(
        {
          loginId: callback.loginId,
          callbackUrl: callback.callbackUrl,
          createdAt: callback.createdAt,
        },
        now()
      );
    }
  }

  /**
   * Starts a ChatGPT login, or resumes the one still inside its deadline, so the
   * phone never opens a second browser tab for a single sign-in.
   */
  async function beginLogin(): Promise<GptLoginStart> {
    const current = requireSession("Signing in");
    const held = currentLogin(pendingLogin, now());
    if (held) {
      return { loginId: held.loginId, authUrl: held.authUrl, expiresAt: held.expiresAt };
    }
    const value = (await current.rpc.request(
      "account/login/start",
      loginStartParams() as unknown as JsonValue
    )) as JsonValue;
    const started = decodeLoginStart(value);
    if (!started) throw new Error("The Mac did not return a sign-in link.");
    pendingLogin = {
      loginId: started.loginId,
      authUrl: started.authUrl,
      startedAt: now(),
      expiresAt: started.expiresAt,
    };
    // A new flow supersedes a call-back the previous one captured.
    pendingCallback = null;
    await persistLoginState();
    accountVersion += 1;
    publish();
    return started;
  }

  /**
   * Sends a browser call-back to Codex, which is the side that can exchange it.
   * A failure keeps the call-back so the user can retry without redoing OAuth.
   */
  async function interpretCallback(current: PhoneSession, callback: GptLoginCallback): Promise<void> {
    try {
      await current.rpc.request(
        "account/login/complete",
        loginCompleteParams(callback.loginId, callback.callbackUrl) as unknown as JsonValue
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      accountAlerts.unshift(`ChatGPT sign-in did not complete: ${message}`);
      if (accountAlerts.length > 5) accountAlerts.pop();
      accountVersion += 1;
      publish();
      throw error instanceof Error ? error : new Error(message);
    }
    pendingLogin = null;
    pendingCallback = null;
    await persistLoginState();
    accountAlerts.length = 0;
    accountVersion += 1;
    publish();
  }

  async function connect(pairingText?: string): Promise<PhoneConnectResult> {
    await profileHydration;
    // A sign-in that was still valid when the phone last stopped resumes here.
    restoreLoginState();
    let pairing: PairingPayload | null = null;
    if (typeof pairingText === "string" && pairingText.trim()) {
      pairing = parsePairingPayload(pairingText.trim());
      if (!pairing) {
        snapshot = { ...snapshot, lastError: "That pairing payload could not be read." };
        publish();
        return { ok: false, message: "That pairing payload could not be read." };
      }
    } else if (!profile.trustedMac) {
      snapshot = { ...snapshot, lastError: "Paste the pairing payload from the Mac first." };
      publish();
      return { ok: false, message: "Paste the pairing payload from the Mac first." };
    }

    const trusted = profile.trustedMac;
    const identityForSession = await ensureIdentity();
    if (session) {
      session.stop();
      session = null;
    }
    session = createPhoneSession({
      pairing: pairing ?? undefined,
      trusted: pairing || !trusted
        ? undefined
        : { macDeviceId: trusted.macDeviceId, relayUrl: trusted.relayUrl, post: config.post },
      identity: identityForSession,
      phoneDeviceId: profile.phoneDeviceId,
      connector: config.connector,
      reconnect: config.reconnect ?? true,
      now,
    });
    let linkWasEncrypted = false;
    session.onStateChange(() => {
      const state = session?.state() ?? "idle";
      // Catching up after a drop: the events sent while the socket was down are
      // lost, so open tasks are re-read and activity is re-subscribed.
      if (state === "encrypted" && !linkWasEncrypted) {
        linkWasEncrypted = true;
        void recoverOpenThreads().catch(() => undefined);
        void resyncActivity().catch(() => undefined);
      } else if (state !== "encrypted") {
        linkWasEncrypted = false;
      }
      publish();
    });
    session.onServerRequest(() => {
      // Approvals and prompts must surface immediately, not on the next refresh.
      for (const handler of pendingHandlers) handler();
    });
    session.onNotification((envelope) => {
      const method = typeof envelope.method === "string" ? envelope.method : "";
      if (!method) return;
      const params =
        envelope.params && typeof envelope.params === "object" && !Array.isArray(envelope.params)
          ? (envelope.params as JsonObject)
          : {};
      noteNotification(method, params);
      for (const watcher of [...notificationWatchers]) watcher(method, params);
      // A desktop-side settings change has to reach the composer, not just the
      // feed, so listeners get one publish per notification.
      publish();
    });
    session.start();
    await session.ready();
    publish();
    const ok = session.state() === "encrypted";
    if (ok && pairing) await rememberMac(pairing);
    // A call-back captured while offline is handed to Codex once the link is up;
    // OAuth codes expire, so a failure just drops it and the user starts again.
    const waiting = currentCallback(pendingCallback, now());
    if (ok && waiting && session) {
      const live = session;
      void interpretCallback(live, waiting).catch(() => undefined);
    }
    return {
      ok,
      message: ok
        ? `Connected to ${session.displayName() ?? "the Mac"}.`
        : session.lastError() ?? "The Mac did not accept the secure session.",
    };
  }

  function requireLive(): boolean {
    return snapshot.state === "encrypted";
  }
  function requireSession(task: string): PhoneSession {
    if (!session) throw new Error(`${task} needs a connected Mac.`);
    return session;
  }

  /**
   * Loads the newest turns through `thread/turns/list`, then falls back to the
   * single `thread/read` for runtimes that cannot page. Returns the metadata
   * reply on success, or null when the caller should do the legacy read.
   */
  async function hydrateThreadHistory(
    current: PhoneSession,
    threadId: string,
    model: ThreadModel
  ): Promise<JsonValue | null> {
    if (turnPaginationSupport === false) return null;
    try {
      const page = decodeTurnsPage(
        await current.rpc.request("thread/turns/list", turnsListParams(threadId, { limit: TURN_PAGE_SIZE }))
      );
      turnPaginationSupport = true;
      // The turn page carries no task row, so ask for metadata without turns;
      // a runtime that ignores `includeTurns` simply answers with everything.
      let read: JsonValue = null;
      let metadata: Record<string, unknown> = { id: threadId };
      try {
        read = (await current.rpc.request("thread/read", {
          threadId,
          includeTurns: false,
        } as unknown as JsonValue)) as JsonValue;
        const row = threadMetadataFromRead(read);
        if (row) metadata = { ...row, id: threadId };
      } catch {
        // The turn page alone still renders; metadata arrives with the list.
      }
      model.applyThreadRead({ thread: { ...metadata, turns: chronologicalTurns(page.turns) } } as JsonValue);
      if (page.nextCursor) turnCursors.set(threadId, page.nextCursor);
      else turnCursors.delete(threadId);
      return read;
    } catch (error) {
      if (turnPaginationUnsupported(error)) {
        turnPaginationSupport = false;
        return null;
      }
      throw error;
    }
  }

  /** One older page, merged ahead of everything already on screen. */
  async function fetchOlderTurns(threadId: string): Promise<number> {
    const cursor = turnCursors.get(threadId);
    if (!cursor) return 0;
    const current = requireSession("Loading earlier turns");
    const page = decodeTurnsPage(
      await current.rpc.request("thread/turns/list", turnsListParams(threadId, { limit: OLDER_TURN_PAGE_SIZE, cursor }))
    );
    const added = getModel(threadId).prependHistoryTurns(chronologicalTurns(page.turns));
    if (page.nextCursor) turnCursors.set(threadId, page.nextCursor);
    else turnCursors.delete(threadId);
    return added;
  }

  /** Records what a scan reported; the pairing screen reads it, `lastError` does not. */
  function publishScanNotice(notice: string | null): void {
    snapshot = { ...snapshot, scanNotice: notice };
    publish();
  }

  async function scanPairingCode(): Promise<PairingCodeRead> {
    let text: string;
    try {
      text = await scanner.scan();
    } catch (error) {
      // A cancelled scan is what the user asked for: say nothing about it.
      const message = scanFailureMessage(error);
      publishScanNotice(message || null);
      return { kind: "error", message };
    }
    return finishScan(text);
  }

  async function readPairingImage(bytes: Uint8Array): Promise<PairingCodeRead> {
    if (bytes.length === 0) {
      const message = "That picture is empty.";
      publishScanNotice(message);
      return { kind: "error", message };
    }
    let text: string | null;
    try {
      text = await scanner.readImage(bytes);
    } catch (error) {
      const message = error instanceof Error ? error.message.trim() : "";
      publishScanNotice(message || "That picture could not be read.");
      return { kind: "error", message: message || "That picture could not be read." };
    }
    if (text === null) {
      const message = "That picture does not hold a pairing code.";
      publishScanNotice(message);
      return { kind: "error", message };
    }
    return finishScan(text);
  }

  /** Classifies the text a scan found and records what it reported. */
  function finishScan(text: string): PairingCodeRead {
    const read = readPairingCode(text, now());
    const problem =
      read.kind === "payload"
        ? null
        : read.kind === "shortCode"
          ? "That is the short pairing code. Type it into the pairing screen instead of scanning it."
          : read.message;
    publishScanNotice(problem);
    return read;
  }

  return {
    snapshot: () => snapshot,
    scanPairingCode,
    readPairingImage,
    refresh: () => {
      publish();
    },
    connect,
    disconnect: () => {
      if (session) session.stop();
      session = null;
      publish();
    },
    ready: () => profileHydration,
    trustedMacs: () => trustedMacsOf(profile),
    activeMacId: () => activeTrustedMac(profile)?.macDeviceId ?? null,
    forgetMac,
    renameMac,
    switchToMac,
    skills: async (cwds = [], forceReload = false) => {
      const current = requireSession("Loading skills");
      const normalized = cwds.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
      const params: Record<string, JsonValue> = {};
      if (normalized.length) params.cwds = normalized as unknown as JsonValue;
      if (forceReload) params.forceReload = true;
      let value: JsonValue;
      try {
        value = (await current.rpc.request("skills/list", params as unknown as JsonValue)) as JsonValue;
      } catch (error) {
        // Older runtimes only accept a single `cwd`; the original retries that way.
        if (!normalized.length || !shouldRetryWithCwd(error)) throw error;
        const fallback: Record<string, JsonValue> = { cwd: normalized[0]! };
        if (forceReload) fallback.forceReload = true;
        value = (await current.rpc.request("skills/list", fallback as unknown as JsonValue)) as JsonValue;
      }
      const scoped = decodeSkills(value);
      if (scoped === null) throw new Error("skills/list response missing skills");
      if (!normalized.length) return mergeSkills(scoped);
      // Some runtimes answer only cwd-scoped skills; the global pass keeps
      // personal skills visible from project tasks.
      const globalParams: Record<string, JsonValue> = forceReload ? { forceReload: true } : {};
      let global: PhoneSkill[] = [];
      try {
        const value2 = (await current.rpc.request("skills/list", globalParams as unknown as JsonValue)) as JsonValue;
        global = decodeSkills(value2) ?? [];
      } catch {
        global = [];
      }
      return mergeSkills(scoped, global);
    },
    plugins: async (cwds = [], forceReload = false) => {
      const current = requireSession("Loading plugins");
      const normalized = cwds.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
      const params: Record<string, JsonValue> = {};
      if (normalized.length) params.cwds = normalized as unknown as JsonValue;
      if (forceReload) params.forceReload = true;
      const value = (await current.rpc.request("plugin/list", params as unknown as JsonValue)) as JsonValue;
      const decoded = decodePlugins(value);
      if (decoded === null) throw new Error("plugin/list response missing marketplaces");
      return mentionablePlugins(decoded);
    },
    fileMatches: async (roots: string[], query: string, cancellationToken?: string | null) => {
      const current = requireSession("Searching files");
      const normalizedRoots = roots.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
      const trimmed = query.trim();
      // The runtime rejects an empty query, and the original returns before asking.
      if (!trimmed || !normalizedRoots.length) return [];
      const params: Record<string, JsonValue> = {
        query: trimmed,
        roots: normalizedRoots as unknown as JsonValue,
      };
      if (cancellationToken) params.cancellationToken = cancellationToken;
      else params.cancellationToken = null;
      const value = (await current.rpc.request(
        "fuzzyFileSearch",
        params as unknown as JsonValue
      )) as JsonValue;
      if (!isJsonObject(value) || !("files" in value)) {
        // The original refuses to guess: no `result.files` means the runtime is
        // not answering this method, so the panel closes instead of listing junk.
        throw new Error("fuzzyFileSearch response missing result.files");
      }
      return rankFileMatches(decodeFileMatches(value, normalizedRoots[0] ?? ""));
    },
    readWorkspaceFile: async (path: string, cwd: string, memo) => {
      const current = requireSession("Opening the file");
      const params: Record<string, JsonValue> = { path, includeContent: true };
      if (cwd) params.cwd = cwd;
      if (memo) {
        params.ifByteLength = memo.ifByteLength;
        if (typeof memo.ifMtimeMs === "number") params.ifMtimeMs = memo.ifMtimeMs;
      }
      const value = (await current.rpc.request(
        "workspace/readFile",
        params as unknown as JsonValue
      )) as JsonValue;
      return filePreviewFrom(value, path);
    },
    readWorkspaceImage: async (path: string, cwd: string, memo) => {
      const current = requireSession("Opening the image");
      const params: Record<string, JsonValue> = {
        path,
        includeData: true,
        maxPixelDimension: IMAGE_PREVIEW_MAX_PIXEL_DIMENSION,
      };
      if (cwd) params.cwd = cwd;
      if (memo) {
        params.ifByteLength = memo.ifByteLength;
        if (typeof memo.ifMtimeMs === "number") params.ifMtimeMs = memo.ifMtimeMs;
        if (typeof memo.ifPreviewMaxPixelDimension === "number") {
          params.ifPreviewMaxPixelDimension = memo.ifPreviewMaxPixelDimension;
        }
      }
      const value = (await current.rpc.request(
        "workspace/readImage",
        params as unknown as JsonValue
      )) as JsonValue;
      return imagePreviewFrom(value, path);
    },
    revertPreview: async (cwd: string, forwardPatch: string) => {
      const current = requireSession("Checking the revert");
      const value = (await current.rpc.request("workspace/revertPatchPreview", {
        cwd,
        forwardPatch,
      } as unknown as JsonValue)) as JsonValue;
      return revertPreviewFrom(value);
    },
    revertApply: async (cwd: string, forwardPatch: string) => {
      const current = requireSession("Reverting");
      const value = (await current.rpc.request("workspace/revertPatchApply", {
        cwd,
        forwardPatch,
      } as unknown as JsonValue)) as JsonValue;
      return revertResultFrom(value);
    },
    gitStatus: async (cwd: string) => {
      const current = requireSession("Reading Git status");
      const value = (await current.rpc.request("git/status", { cwd } as unknown as JsonValue)) as JsonValue;
      return gitStatusFrom(value);
    },
    runGitAction: async (cwd, kind, actionOptions = {}) => {
      const current = requireSession("Running the Git action");
      const action = gitAction(kind);
      const params: Record<string, JsonValue> = { cwd };
      if (actionOptions.message && actionOptions.message.trim()) params.message = actionOptions.message.trim();
      if (actionOptions.model && actionOptions.model.trim()) params.model = actionOptions.model.trim();
      if (actionOptions.baseBranch && actionOptions.baseBranch.trim()) {
        params.baseBranch = actionOptions.baseBranch.trim();
      }
      if (actionOptions.featureBranch) params.featureBranch = true;

      if (action.stacked) {
        const progressId = randomId(16);
        params.action = action.stacked;
        params.progressId = progressId;
        let progress = startGitProgress(
          kind,
          plannedGitPhases(kind, {
            hasCustomCommitMessage: typeof params.message === "string",
            featureBranch: actionOptions.featureBranch === true,
          })
        );
        actionOptions.onProgress?.(progress);
        const unsubscribe = watchNotification((method, notificationParams) => {
          if (method !== STACKED_PROGRESS_METHOD) return;
          const id = typeof notificationParams.progressId === "string" ? notificationParams.progressId : "";
          if (id !== progressId) return;
          progress = applyGitProgress(
            progress,
            parseGitPhase(notificationParams.phase),
            parseGitPhaseStatus(notificationParams.status)
          );
          actionOptions.onProgress?.(progress);
        });
        try {
          return (await current.rpc.request("git/runStackedAction", params as unknown as JsonValue)) as JsonValue;
        } finally {
          unsubscribe();
        }
      }

      switch (kind) {
        case "initialize":
          return (await current.rpc.request("git/init", { cwd } as unknown as JsonValue)) as JsonValue;
        case "syncNow":
          return (await current.rpc.request("git/pull", { cwd } as unknown as JsonValue)) as JsonValue;
        case "discardRuntimeChangesAndSync":
          return (await current.rpc.request("git/resetToRemote", {
            cwd,
            confirm: "discard_runtime_changes",
          } as unknown as JsonValue)) as JsonValue;
        default:
          throw new Error(`${action.title} is not a bridge action.`);
      }
    },
    planModeSupported: async (force = false) => {
      if (planSupport !== null && !force) return planSupport;
      const current = requireSession("Checking plan mode");
      try {
        const value = (await current.rpc.request("collaborationMode/list", {} as JsonValue)) as JsonValue;
        planSupport = supportsPlanCollaborationMode(value);
      } catch {
        // An older runtime may not implement the endpoint at all.
        planSupport = false;
      }
      return planSupport;
    },
    modelOptions: async (force = false) => {
      if (modelCatalog.length && !force) return [...modelCatalog];
      const current = requireSession("Loading models");
      const value = (await current.rpc.request("model/list", {
        cursor: null,
        limit: 50,
        includeHidden: false,
      } as unknown as JsonValue)) as JsonValue;
      modelCatalog = normalizeModelList(value);
      return [...modelCatalog];
    },
    opencodeModels: async (force = false) => {
      if (opencodeCatalog.length && !force) return [...opencodeCatalog];
      const current = requireSession("Loading OpenCode models");
      try {
        opencodeCatalog = decodeOpencodeModels(
          (await current.rpc.request("remodex/opencode/models", {} as JsonValue)) as JsonValue
        );
      } catch (error) {
        // No OpenCode on this Mac is a normal answer, not a broken phone.
        opencodeCatalog = [];
        throw error;
      }
      return [...opencodeCatalog];
    },
    startOpencodeThread: async (input) => {
      const current = requireSession("Starting an OpenCode task");
      const modelId = input.modelId.trim();
      if (!modelId) throw new Error("Choose an OpenCode model first.");
      const params = opencodeThreadStartParams({
        cwd: input.cwd,
        modelId,
        variant: input.variant,
        title: input.title,
      });
      const reply = (await current.rpc.request("thread/start", params as unknown as JsonValue)) as JsonValue;
      const thread = isJsonObject(reply) ? reply.thread : null;
      if (!isJsonObject(thread)) return null;
      const threadId = asTrimmedString(thread.id);
      if (threadId) {
        // A fresh task starts on the model the phone picked, so the next turn
        // keeps sending the `provider/model` id OpenCode expects.
        lastModelByThread.set(threadId, modelId);
        turnOptionsByThread.set(threadId, {
          ...turnOptionsFor(threadId),
          model: modelId,
          effort: input.variant ?? "",
        });
      }
      return threadId || null;
    },
    piModels: async (force = false) => {
      if (piCatalog.length && !force) return [...piCatalog];
      const current = requireSession("Loading Pi models");
      piCatalog = decodePiModels(
        (await current.rpc.request("remodex/pi/models", {} as JsonValue)) as JsonValue
      );
      return [...piCatalog];
    },
    startPiThread: async (input) => {
      const current = requireSession("Starting a Pi task");
      const modelId = input.modelId.trim();
      if (!modelId) throw new Error("Choose a Pi model first.");
      const params = piThreadStartParams({
        cwd: input.cwd,
        modelId,
        effort: input.effort,
        title: input.title,
      });
      const reply = (await current.rpc.request("thread/start", params as unknown as JsonValue)) as JsonValue;
      const thread = isJsonObject(reply) ? reply.thread : null;
      if (!isJsonObject(thread)) return null;
      const threadId = asTrimmedString(thread.id);
      if (threadId) {
        // A fresh Pi task starts on the model the phone picked, so the next turn
        // keeps sending the `pi/<provider>/<model>` id the bridge expects.
        lastModelByThread.set(threadId, modelId);
        turnOptionsByThread.set(threadId, {
          ...turnOptionsFor(threadId),
          model: modelId,
          effort: input.effort ?? "",
        });
      }
      return threadId || null;
    },
    pets: async (includeData = true) => {
      const current = requireSession("Loading Codex pets");
      // `pet/list` stays metadata-only: the sheets are megabytes each, and only
      // the pet on screen needs one.
      const value = (await current.rpc.request("pet/list", {
        includeData: false,
        metadataOnly: true,
      } as JsonValue)) as JsonValue;
      const listed = decodePets(value);
      if (!includeData) return listed;
      const hydrated: PetCatalogEntry[] = [];
      for (const pet of listed) {
        if (pet.spritesheetDataUrl) {
          hydrated.push(pet);
          continue;
        }
        try {
          // `pet/read` answers with the pet itself, not a list.
          const read = decodePet(
            (await current.rpc.request("pet/read", { id: pet.id } as JsonValue)) as JsonValue
          );
          hydrated.push(read ?? pet);
        } catch {
          // A pet without a readable sheet simply cannot be drawn here.
          hydrated.push(pet);
        }
      }
      return hydrated;
    },
    listThreads: async () => {
      const current = requireSession("Loading tasks");
      const value = (await current.listThreads({ limit: 50 })) as JsonValue;
      const rows = normalizeThreadList(value, now());
      // Settings the Mac stored ride on the rows, so opening a task does not need
      // a second `thread/read` round trip to learn its model or permission mode.
      for (const row of rows) {
        if (row.runtimeSettings) applyRuntimeSettings(row.id, row.runtimeSettings);
      }
      return rows.filter((row) => !hiddenThreadIds.has(row.id));
    },
    listArchivedThreads: async () => {
      const current = requireSession("Loading archived tasks");
      // `archived: true` is the app-server's own filter; the same page decoder
      // normalises whatever shape the runtime answers with.
      const value = (await current.listThreads({
        archived: true,
        limit: 50,
      } as unknown as JsonValue)) as JsonValue;
      return normalizeThreadList(value, now());
    },
    openThread: async (threadId) => {
      const current = requireSession("Opening the task");
      const value = (await current.readThread(threadId)) as JsonValue;
      return threadMessageLines(value, 40);
    },
    threadModel: (threadId) => loadThreadModel(threadId),
    hasOlderTurns: (threadId) => turnCursors.has(threadId),
    loadOlderTurns: (threadId) => fetchOlderTurns(threadId),
    steerTurn: async (threadId, text, turnId) => {
      const current = requireSession("Sending guidance");
      if (!requireLive()) throw new Error("The secure channel is not ready yet.");
      const input: JsonValue[] = [{ type: "text", text: text.trim() } as JsonValue];
      const params: Record<string, JsonValue> = { threadId, input };
      if (turnId) params.expectedTurnId = turnId;
      await current.rpc.request("turn/steer", params as unknown as JsonValue);
    },
    updateThreadSettings: async (threadId, settings) => {
      const current = requireSession("Updating the task settings");
      const params: Record<string, JsonValue> = { threadId };
      if (settings.model !== undefined) {
        params.model = settings.model;
        const trimmedModel = String(settings.model ?? "").trim();
        if (trimmedModel) lastModelByThread.set(threadId, trimmedModel);
      }
      if (settings.effort !== undefined) params.effort = settings.effort;
      if (settings.approvalPolicy !== undefined) params.approvalPolicy = settings.approvalPolicy;
      if (settings.sandboxPolicy !== undefined) params.sandboxPolicy = settings.sandboxPolicy;
      if (settings.serviceTier !== undefined) params.serviceTier = settings.serviceTier;
      if (settings.collaborationMode !== undefined) {
        params.collaborationMode = settings.collaborationMode;
      }
      return (await current.rpc.request("thread/settings/update", params)) as JsonValue;
    },
    accessMode: (threadId) => accessModeFor(threadId),
    setAccessMode: async (threadId, mode) => {
      const current = requireSession("Updating the task permissions");
      const attempts = accessModeAttempts(mode);
      let lastError: unknown = null;
      for (const attempt of attempts) {
        try {
          await current.rpc.request("thread/settings/update", {
            threadId,
            ...attempt,
          } as unknown as JsonValue);
          accessModeByThread.set(threadId, mode);
          return mode;
        } catch (error) {
          lastError = error;
          // Only a rejected *field* is worth another spelling; a stale thread id
          // or a transport failure would fail the same way again.
          const retry =
            namesField(error, "sandbox") ||
            namesField(error, "approvalPolicy") ||
            namesField(error, "approvalsReviewer");
          if (!retry) throw error;
        }
      }
      throw lastError instanceof Error ? lastError : new Error("The Mac refused every permission spelling.");
    },
    archiveThread: async (threadId, archived) => {
      const current = requireSession(archived ? "Archiving the task" : "Restoring the task");
      await current.rpc.request(archived ? "thread/archive" : "thread/unarchive", {
        threadId,
      } as unknown as JsonValue);
      // An archived task has no section to sit in, so its pin has nowhere to go.
      if (archived) await forgetPin(threadId);
    },
    pinnedThreadIds: () => [...pinnedIds],
    togglePinnedThread: async (threadId: string) => {
      const target = threadId.trim();
      if (!target) throw new Error("A task id is required to pin it.");
      const index = pinnedIds.indexOf(target);
      if (index >= 0) pinnedIds.splice(index, 1);
      else pinnedIds.push(target);
      profile = { ...profile, pinnedThreadIds: [...pinnedIds] };
      await store.save(profile).catch(() => undefined);
      return index < 0;
    },
    compactThread: async (threadId) => {
      const current = requireSession("Compacting the task");
      // The app-server answers once the compaction turn is queued; the running
      // state arrives as `turn/started` like any other turn.
      await current.rpc.request("thread/compact/start", { threadId } as unknown as JsonValue);
    },
    startReview: async (threadId: string, target: CodexReviewTarget) => {
      const current = requireSession("Starting a review");
      const params = reviewStartParams(threadId, target);
      // The runtime answers once the review turn is queued; the turn itself
      // arrives as `turn/started`, so the reply is not the result to show.
      await current.rpc.request("review/start", params as unknown as JsonValue);
      return reviewPromptText(target);
    },
    contextUsage: (threadId: string) => contextUsageByThread.get(String(threadId ?? "").trim()) ?? null,
    refreshContextUsage: async (threadId: string) => {
      const target = String(threadId ?? "").trim();
      if (!target) return null;
      const current = requireSession("Reading context usage");
      try {
        const reply = await current.rpc.request("thread/contextWindow/read", { threadId: target } as unknown as JsonValue);
        const usage = contextUsageFromReply(reply);
        if (!usage) return contextUsageByThread.get(target) ?? null;
        const merged = mergeContextUsage(contextUsageByThread.get(target), usage) ?? usage;
        contextUsageByThread.set(target, merged);
        return merged;
      } catch {
        // An older runtime may not answer this method; the cached frame still stands.
        return contextUsageByThread.get(target) ?? null;
      }
    },
    followActivity: async (threadId: string) => {
      const target = String(threadId ?? "").trim();
      if (!target || followedThreads.has(target)) return;
      const current = requireSession("Following the task");
      followedThreads.add(target);
      try {
        await current.rpc.request("remodex/activity/subscribe", { threadId: target } as unknown as JsonValue);
      } catch (error) {
        followedThreads.delete(target);
        throw error;
      }
    },
    unfollowActivity: async (threadId: string) => {
      const target = String(threadId ?? "").trim();
      if (!target || !followedThreads.delete(target)) return;
      activityMirror.forget(target);
      const current = session;
      if (!current) return;
      try {
        await current.rpc.request("remodex/activity/unsubscribe", { threadId: target } as unknown as JsonValue);
      } catch {
        // The Mac dropping the follow is enough; a stale follow is harmless.
      }
    },
    activity: (threadId: string) => activityMirror.entry(threadId),
    renameThread: async (threadId, name) => {
      const trimmed = name.trim();
      if (!trimmed) throw new Error("A task name is required.");
      const current = requireSession("Renaming the task");
      const value = (await current.rpc.request("thread/name/set", {
        threadId,
        name: trimmed,
      } as unknown as JsonValue)) as JsonValue;
      // The bridge echoes the stored name; fall back to the one just sent.
      return firstString(isJsonObject(value) ? value : {}, ["name", "title"]) || trimmed;
    },
    forkThread: async (threadId, options) => {
      const current = requireSession("Forking the task");
      const value = (await current.rpc.request("thread/fork", { threadId } as unknown as JsonValue)) as JsonValue;
      const record = isJsonObject(value) ? value : {};
      // The bridge answers `{forkedThreadId, title}`; a direct app-server reply
      // nests the new thread under `thread`.
      const forked = isJsonObject(record.thread) ? record.thread : {};
      const forkedId =
        firstString(record, ["forkedThreadId", "threadId"]) || firstString(forked, ["id"]) || null;
      // A worktree fork is the same conversation in a different folder, so the move
      // is a settings update rather than a fork parameter.
      const targetCwd = (options?.cwd ?? "").trim();
      if (forkedId && targetCwd) {
        const settings: Record<string, JsonValue> = { threadId: forkedId, cwd: targetCwd };
        await current.rpc.request("thread/settings/update", settings as unknown as JsonValue);
      }
      return {
        threadId: forkedId,
        title: firstString(record, ["title", "name"]) || firstString(forked, ["title", "name"]) || null,
      };
    },
    quickFolders: async () => {
      const current = requireSession("Browsing the Mac's folders");
      // A Mac that predates `project/*` answers with an error, not a list.
      const value = await current.rpc
        .request("project/quickLocations", {} as unknown as JsonValue)
        .catch(() => null);
      return quickFolders(value);
    },
    browseFolders: async (path) => {
      const current = requireSession("Browsing the Mac's folders");
      const requested = (path ?? "").trim();
      const params: Record<string, JsonValue> = requested ? { path: requested } : {};
      const value = await current.rpc.request("project/listDirectory", params as unknown as JsonValue);
      return folderListing(value);
    },
    createFolder: async (parentPath, name) => {
      const current = requireSession("Making a folder on the Mac");
      const value = await current.rpc.request("project/createDirectory", {
        parentPath: parentPath.trim(),
        name: name.trim(),
      } as unknown as JsonValue);
      const created = createdFolderPath(value);
      if (!created) throw new Error("The Mac did not report the folder it made.");
      return created;
    },
    startThread: async (options = {}) => {
      const current = requireSession("Starting a task");
      const params: Record<string, JsonValue> = {};
      const cwd = (options.cwd ?? "").trim();
      if (cwd) params.cwd = cwd;
      const model = (options.model ?? "").trim();
      if (model) params.model = model;
      const value = (await current.rpc.request("thread/start", params as unknown as JsonValue)) as JsonValue;
      const record = isJsonObject(value) ? value : {};
      const thread = isJsonObject(record.thread) ? record.thread : {};
      return {
        threadId: firstString(thread, ["id"]) || firstString(record, ["threadId", "id"]) || null,
        title: firstString(thread, ["title", "name"]) || firstString(record, ["title", "name"]) || null,
      };
    },
    searchThreads: (query, threads) => {
      const needle = query.trim().toLowerCase();
      if (!needle) return threads;
      return threads.filter(
        (thread) =>
          (thread.title ?? "").toLowerCase().includes(needle) ||
          thread.id.toLowerCase().includes(needle) ||
          (thread.cwd ?? "").toLowerCase().includes(needle)
      );
    },
    notificationFeed: () => [...feed],
    openThreadModel: (threadId) => models.get(threadId) ?? null,
    resumeAfterBackground,
    recoverOpenThreads,
    turnOptions: (threadId) => turnOptionsFor(threadId),
    bridgeInfo,
    terminalOutput,
    terminalRunning: () => terminalRunning,
    terminalStatus,
    startTerminal,
    sendTerminalCommand,
    stopTerminal,
    clearTerminal,
    appearance,
    setAppearance,
    alertsEnabled,
    setAlertsEnabled,
    composerDefaults,
    setComposerDefaults,
    setTurnOptions: (threadId, patch) => {
      const next = { ...turnOptionsFor(threadId), ...patch };
      if (next.collaborationMode === "plan" && !next.model.trim()) {
        const remembered = lastModelByThread.get(threadId) ?? "";
        if (remembered) next.model = remembered;
      }
      turnOptionsByThread.set(threadId, next);
      return { ...next };
    },
    applyThreadRuntimeSettings: (threadId, settings) => applyRuntimeSettings(threadId, settings),
    sendPrompt: async (threadId, text) => {
      const current = requireSession("Sending");
      const model = models.get(threadId);
      // A running turn owns the thread even between items, when no row is
      // streaming: queueing on streaming alone would fire a second turn/start
      // into a Mac that is still busy.
      if (text.trim() && (model?.isRunning() || model?.isStreaming())) {
        const list = queued.get(threadId) ?? [];
        list.push(text.trim());
        queued.set(threadId, list);
        return null;
      }
      const value = (await current.startTurn(threadId, text, turnStartExtra(threadId))) as JsonValue;
      return readTurnId(value);
    },
    sendPromptWithImages: async (threadId, text, images, mentions) => {
      const current = requireSession("Sending");
      const input: JsonValue[] = [];
      const prompt = text.trim();
      if (prompt) input.push({ type: "text", text: prompt } as JsonValue);
      for (const image of images) {
        if (!image.dataBase64) continue;
        const url = image.dataBase64.startsWith("data:")
          ? image.dataBase64
          : `data:${image.mimeType || "image/png"};base64,${image.dataBase64}`;
        input.push({ type: "image", url } as JsonValue);
      }
      // Skills and `@plugin` mentions ride along as structured input items, the
      // way the original app sends them.
      if (mentions) input.push(...mentionInputItems(mentions));
      if (!input.length) throw new Error("A prompt needs text or at least one image.");
      const result = await current.rpc.request("turn/start", {
        ...(turnStartExtra(threadId) ?? {}),
        threadId,
        input,
      } as unknown as JsonValue);
      return readTurnId(result as JsonValue);
    },
    answerUserInput: async (threadId, requestId, answer, questionId) => {
      const current = requireSession("Answering the prompt");
      const text = answer.trim();
      if (!text) throw new Error("Type an answer before sending it.");
      const request = current.pendingRequests().find((entry) => entry.id === requestId);
      if (!request) throw new Error("That prompt is no longer waiting for an answer.");
      const params = (request.params ?? {}) as Record<string, JsonValue>;
      const questions = Array.isArray(params.questions) ? (params.questions as JsonValue[]) : [];
      const first = questions.length ? (questions[0] as Record<string, JsonValue>) : null;
      const key =
        questionId ||
        (first && typeof first.id === "string" ? first.id : requestId);
      await current.respondToRequest(requestId, { answers: { [key]: { answers: [text] } } } as unknown as JsonValue);
      const model = models.get(threadId);
      model?.applyNotification("item/completed", {
        threadId,
        item: { id: requestId, type: "userInputPrompt", text },
      });
    },
    resolveApproval: async (threadId, requestId, decision) => {
      const current = requireSession("Sending the approval");
      const request = current.pendingRequests().find((entry) => entry.id === requestId);
      if (!request) throw new Error("That approval is no longer pending.");
      const params = (request.params ?? {}) as Record<string, JsonValue>;
      const normalized = request.method.trim();
      const accepted = decision === "approve";
      const result: JsonValue =
        normalized === "item/permissions/requestApproval"
          ? ({ permissions: accepted ? (params.permissions ?? {}) : {}, scope: "turn" } as unknown as JsonValue)
          : ({ decision: accepted ? "accept" : "decline" } as unknown as JsonValue);
      await current.respondToRequest(requestId, result);
      const model = models.get(threadId);
      model?.applyNotification("item/completed", {
        threadId,
        item: {
          id: requestId,
          type: "autoApprovalReview",
          text: accepted ? "Approved" : "Declined",
        },
      });
    },
    queuedPrompts: (threadId) => [...(queued.get(threadId) ?? [])],
    takeQueuedPrompt: (threadId, index) => {
      const list = queued.get(threadId) ?? [];
      const next = withoutQueuedPrompt(list, index);
      if (next === null) return null;
      if (next.length) queued.set(threadId, next);
      else queued.delete(threadId);
      publish();
      return list[index] ?? null;
    },
    dropQueuedPrompt: (threadId, index) => {
      const list = queued.get(threadId) ?? [];
      const next = withoutQueuedPrompt(list, index);
      if (next === null) return;
      if (next.length) queued.set(threadId, next);
      else queued.delete(threadId);
      publish();
    },
    pendingRequests: () => (session ? session.pendingRequests() : []),
    request: (method: string, params?: JsonValue) => {
      if (!session || snapshot.state !== "encrypted") {
        return Promise.reject(new Error("This phone is not connected to a Mac yet."));
      }
      return session.rpc.request(method, params);
    },
    transcribeVoice: async (audioBase64, clip) => {
      if (!session || snapshot.state !== "encrypted") {
        throw new Error("This phone is not connected to a Mac yet.");
      }
      let reply: JsonValue;
      try {
        // The Mac uploads the clip; ChatGPT can take a while to answer.
        reply = await session.rpc.request("voice/transcribe", voiceTranscribeParams(clip, audioBase64), {
          timeoutMs: VOICE_TRANSCRIBE_TIMEOUT_MS,
        });
      } catch (error) {
        // A bridge error carries its code in `data.errorCode`; anything else is
        // a transport failure with only a message.
        const code = error instanceof RpcRequestError ? rpcErrorCode(error) : "";
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(voiceFailureMessage(code, message));
      }
      const record = isJsonObject(reply) ? reply : null;
      const text = record ? asTrimmedString(record.text ?? record.transcript) : "";
      if (!text) {
        const message = record ? (asTrimmedString(record.message) ?? "") : "";
        throw new Error(voiceFailureMessage("", message || "The Mac returned no transcript."));
      }
      return text;
    },
    onNotification: (handler) => watchNotification(handler),
    onPendingChange: (handler) => {
      pendingHandlers.push(handler);
    },
    interruptTurn: async (threadId, turnId) => {
      const current = requireSession("Stopping the turn");
      await current.interruptTurn(threadId, turnId);
    },
    rateLimits: async () => {
      const current = requireSession("Reading usage limits");
      let value: JsonValue;
      try {
        // Runtimes disagree on whether params must be null or an object.
        value = (await current.rpc.request("account/rateLimits/read", null)) as JsonValue;
      } catch (error) {
        value = (await current.rpc.request(
          "account/rateLimits/read",
          {} as unknown as JsonValue
        )) as JsonValue;
      }
      const buckets = rateLimitBucketsFromMessage(value);
      if (buckets.length > 0) rateLimits = mergeRateLimitBuckets(rateLimits, buckets);
      return visibleRateLimitRows(rateLimits);
    },
    lastRateLimits: () => visibleRateLimitRows(rateLimits),
    threadGoal: async (threadId: string) => {
      const current = requireSession("Reading the task goal");
      try {
        const value = (await current.rpc.request(
          "thread/goal/get",
          { threadId } as unknown as JsonValue
        )) as JsonValue;
        const goal = goalFromReply(value);
        if (goal) goalsByThread.set(threadId, goal);
        else goalsByThread.delete(threadId);
        return goal;
      } catch (error) {
        // A runtime without goals, or a temporary thread, simply has no goal;
        // the mirror drops a stale chip but a transport blip keeps it.
        const message = error instanceof Error ? error.message : String(error);
        const code = isJsonObject(error) && typeof error.code === "number" ? error.code : null;
        const text = goalErrorMessage(message, code);
        if (text === GOAL_EPHEMERAL_MESSAGE || text === GOAL_UNSUPPORTED_MESSAGE) {
          goalsByThread.delete(threadId);
          return null;
        }
        throw new Error(text);
      }
    },
    lastThreadGoal: (threadId: string) => goalsByThread.get(threadId) ?? null,
    setThreadGoal: async (threadId: string, update: PhoneGoalUpdate) => {
      const current = requireSession("Changing the task goal");
      const params = goalSetParams(threadId, update);
      try {
        const value = (await current.rpc.request(
          "thread/goal/set",
          params as unknown as JsonValue
        )) as JsonValue;
        const goal = goalFromReply(value);
        if (!goal) throw new Error("The Codex runtime returned an unexpected goal payload.");
        goalsByThread.set(goal.threadId, goal);
        publish();
        return goal;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = isJsonObject(error) && typeof error.code === "number" ? error.code : null;
        throw new Error(goalErrorMessage(message, code));
      }
    },
    clearThreadGoal: async (threadId: string) => {
      const current = requireSession("Clearing the task goal");
      try {
        const value = (await current.rpc.request(
          "thread/goal/clear",
          { threadId } as unknown as JsonValue
        )) as JsonValue;
        goalsByThread.delete(threadId);
        publish();
        return isJsonObject(value) && value.cleared === true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = isJsonObject(error) && typeof error.code === "number" ? error.code : null;
        throw new Error(goalErrorMessage(message, code));
      }
    },
    accountLines: async () => {
      const current = requireSession("Reading the account");
      return accountRows((await current.accountStatus()) as JsonValue);
    },
    startGptLogin: () => beginLogin(),
    startGptLoginOnMac: async () => {
      const started = await beginLogin();
      const current = requireSession("Opening the sign-in page");
      // The Mac opens its own browser; the phone keeps the link as a fallback.
      await current.rpc.request(
        "account/login/openOnMac",
        { authUrl: started.authUrl } as unknown as JsonValue
      );
      return started;
    },
    cancelGptLogin: async () => {
      const login = currentLogin(pendingLogin, now());
      const current = session;
      if (current && login) {
        try {
          await current.rpc.request(
            "account/login/cancel",
            { loginId: login.loginId } as unknown as JsonValue
          );
        } catch {
          // The Mac forgetting it is the same outcome as cancelling it here.
        }
      }
      pendingLogin = null;
      pendingCallback = null;
      await persistLoginState();
      accountVersion += 1;
      publish();
    },
    completeGptLogin: async (callbackUrl: string) => {
      const current = requireSession("Finishing the sign-in");
      const login = currentLogin(pendingLogin, now());
      if (!login) throw new Error("Start the sign-in before opening the call-back link.");
      const captured = loginCallbackFrom(callbackUrl, login.loginId, now(), loginCallbackScheme());
      if (!captured.ok) throw new Error(captured.reason);
      pendingCallback = captured.callback;
      await persistLoginState();
      await interpretCallback(current, captured.callback);
    },
    receiveGptLoginCallback: async (url: string) => {
      // A link this app was opened with might be a task, so only a real
      // sign-in call-back is claimed; the rest falls through to the deep link.
      const login = currentLogin(pendingLogin, now());
      if (!login || !isExpectedLoginCallback(url, loginCallbackScheme())) return false;
      const captured = loginCallbackFrom(url, login.loginId, now(), loginCallbackScheme());
      if (!captured.ok) return false;
      pendingCallback = captured.callback;
      await persistLoginState();
      // Offline, the call-back waits here until the Mac is reachable again.
      if (session) await interpretCallback(session, captured.callback);
      return true;
    },
    pendingGptLogin: () => currentLogin(pendingLogin, now()),
    pendingGptLoginCallback: () => currentCallback(pendingCallback, now()),
    lastAccountAlerts: () => [...accountAlerts],
    accountRevision: () => accountVersion,
    takeReplacedThread: () => {
      const [first] = replacedThreads;
      if (first) replacedThreads.delete(first);
      return first ?? null;
    },
    guardianReview: (threadId: string, reviewId: string) => getModel(threadId).guardianReview(reviewId),
    approveGuardianRetry: async (threadId: string, reviewId: string) => {
      const current = requireSession("Approving the retry");
      const model = getModel(threadId);
      const review = model.guardianReview(reviewId);
      if (!review) throw new Error("This denied action is no longer available for approval.");
      if (review.retryApproved) throw new Error("This denied action is already being approved.");
      if (review.retryUnavailableReason) throw new Error(review.retryUnavailableReason);
      // One-shot: a token can only be spent once, and only while this session is
      // the one that saw the review. There is no dedupe on the server.
      const token = guardianTokens.take(threadId, reviewId);
      if (!token) throw new Error(GUARDIAN_RETRY_EXPIRED_REASON);
      const event = token.event;
      try {
        await current.rpc.request("thread/approveGuardianDeniedAction", guardianRetryParams(threadId, event) as unknown as JsonValue);
      } catch (error) {
        // Fail closed: the runtime may have applied an approval whose reply we
        // never saw, so the row must not claim the retry is still available.
        model.markGuardianRetryApproved(reviewId);
        publish();
        const message = error instanceof Error ? error.message : String(error);
        const mapped = goalErrorMessage(message, isJsonObject(error) && typeof error.code === "number" ? error.code : null);
        throw new Error(mapped === message ? GUARDIAN_RETRY_UNREACHABLE_REASON : mapped);
      }
      model.markGuardianRetryApproved(reviewId);
      publish();
    },
    onStateChange: (handler) => {
      handlers.push(handler);
    },
    profileRecord: () => profile,
    stop: () => {
      if (session) session.stop();
      session = null;
    },
  };
}

/** Reads the turn id out of a `turn/start` result. */
export function readTurnId(value: JsonValue | undefined): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, JsonValue>;
  const direct = record.turnId;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const turn = record.turn;
  if (turn && typeof turn === "object" && !Array.isArray(turn)) {
    const id = (turn as Record<string, JsonValue>).id;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  return null;
}
/**
 * `skills/list` is retried with a single `cwd` when older runtimes reject the
 * `cwds` array — same condition the original app uses
 * (`shouldRetrySkillsListWithCwdFallback`).
 */
function shouldRetryWithCwd(error: unknown): boolean {
  const record = (error ?? {}) as { code?: unknown; message?: unknown };
  const code = typeof record.code === "number" ? record.code : null;
  if (code !== null && code !== -32600 && code !== -32602) return false;
  const message = String(record.message ?? "").toLowerCase();
  return (
    message.includes("invalid") ||
    message.includes("unknown field") ||
    message.includes("unrecognized field") ||
    message.includes("missing field") ||
    message.includes("expected") ||
    message.includes("cwds")
  );
}

/** Reads ids out of a `turn/start` result across runtime spellings. */
