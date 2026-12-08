import {
  Clipboard,
  Image,
  Notifications,
  Storage,
  Picker,
  Scroll,
  Text,
  UrlScheme,
  View,
  computed,
  effect,
  lifecycle,
  mount,
  openUrl,
  platform,
  signal,
} from "nsh";
import { Button, DiffView, Editor, Input, Select, TextView, Toggle } from "nsh/base";
import type { JSX } from "nsh/types";
import { toBase64 } from "./src/core/encoding";
import { trustedMacName } from "./src/client/profile";
import type { FolderListing, QuickFolder } from "./src/ui/phone-projects";
import {
  folderChoiceLabel,
  matchFolderEntries,
  shortFolderPath,
} from "./src/ui/phone-projects";
import { isJsonObject, type JsonValue } from "./src/core/json";
import {
  alertToClose,
  badgeAfterFinish,
  completionAlert,
  failureMessageOf,
} from "./src/ui/phone-alerts";

import { bannerClasses, finishBanner, type FinishBanner } from "./src/ui/phone-banner";
import { planApprovalPrompt, type ProposedPlan } from "./src/ui/phone-proposed-plan";
import { sessionDiffLabel, sessionDiffTotals } from "./src/ui/phone-session-diff";
import {
  branchCreateParams,
  branchPickerFrom,
  branchPickerRows,
  branchSwitchParams,
  type BranchPickerRow,
} from "./src/ui/phone-branches";
import { findingLabel, type CodeCommentFinding } from "./src/ui/phone-code-comments";
import { impactHaptic, outcomeHaptic, selectionHaptic } from "./src/ui/phone-haptics";
import { queuedHint, queuedLabel, queuedRows } from "./src/ui/phone-queue";
import { canRenderPatch, parsePatchFiles, patchSummaryLine } from "./src/ui/phone-diffs";
import { parseMermaidFlow, segmentMarkdown } from "./src/ui/phone-mermaid";
import {
  canRemoveWorktree,
  normalizeWorktreeBranch,
  worktreeCreatedNotice,
  worktreeLabel,
  worktreePanelHint,
  worktreeRemovedNotice,
  worktreeRows as managedWorktreeRows,
  worktreeStatusLine,
  type WorktreeRow,
} from "./src/ui/phone-worktrees";
import {
  contextStatusLine,
  draftAfterCommand,
  slashCommandChoices,
  slashCommandHint,
  slashCommandLabel,
  slashCommandQuery,
  type SlashCommand,
} from "./src/ui/phone-commands";
import { terminalViewLines } from "./src/ui/phone-terminal";
import { feedbackMailtoUrl } from "./src/ui/phone-feedback";
import { reviewTargetFromBranch, type CodexReviewTarget } from "./src/ui/phone-review";
import {
  forkBranchName,
  forkProjectPath,
  forkWorktreeParams,
  type ForkDestination,
} from "./src/ui/phone-fork";
import {
  contextUsageBarWidth,
  contextUsageDetail,
  contextUsageLabel,
  contextUsageTone,
  type ContextUsage,
} from "./src/ui/phone-context";
import {
  APP_VERSION,
  HOW_IT_WORKS,
  diagnosticsReport,
  shortDeviceId,
} from "./src/ui/phone-diagnostics";
import {
  bridgeInfoFrom,
  bridgeInfoRows,
  bridgeUpdateHint,
  type PhoneBridgeInfo,
} from "./src/ui/phone-bridge";
import {
  BUBBLE_TONE_OPTIONS,
  TEXT_SCALE_OPTIONS,
  appearanceSummary,
  defaultPhoneAppearance,
  messageRowClass,
  messageTextClass,
  type PhoneAppearance,
} from "./src/ui/phone-appearance";
import { PREVIEW_NOTICE, previewController } from "./src/ui/controller";
import type { BridgeController, BridgeControllerSettings } from "./src/ui/controller";
import { createLiveController } from "./src/ui/live";
import { PHONE_PREVIEW_NOTICE, createLivePhoneController, previewPhoneController } from "./src/ui/live-phone";
import { showsDisclosure, thinkingSectionHeader, type ThinkingSection } from "./src/ui/thinking";
import {
  guardianRowCanRetry,
  guardianRowDetail,
  guardianRowNote,
  phoneMessageRows,
  phonePlanRows,
  phoneSettingLabels,
  phoneStatusLine,
  phoneTaskRows,
} from "./src/ui/phone-views";
import { CLI_COMMANDS, CLI_INSTALL_HINT } from "./src/ui/cli-commands";
import {
  sidebarActivityThreads,
  sidebarThreadGroups,
  taskListEmptyState,
} from "./src/ui/phone-sidebar";
import { activityBadge, sidebarBadgeFromActivity } from "./src/ui/phone-activity";
import type { PhoneMessageRow, PhonePlanRow, PhoneTaskRow } from "./src/ui/phone-views";
import {
  effortChoices,
  fastModeAvailable,
  pickModelSelection,
  reconcileEffort,
} from "./src/ui/phone-models";
import type { PhoneModelOption } from "./src/ui/phone-models";
import {
  TURN_GIT_ACTIONS,
  gitAction,
  gitActionEnabled,
  gitActionResultSummary,
  gitPhaseLines,
  gitStatusSummary,
  gitSyncLabel,
  type PhoneGitStatus,
  type TurnGitActionKind,
} from "./src/ui/phone-git";
import {
  IMAGE_PREVIEW_MAX_PIXEL_DIMENSION as _imageMax,
  imagePreviewCaption,
  imagePreviewMemo,
  previewFallbackNotice,
  previewKind,
} from "./src/ui/phone-images";
import {
  previewBody,
  previewFooter,
  previewHeader,
  previewMemo,
} from "./src/ui/phone-file-preview";
import {
  VOICE_MAX_BYTES,
  prepareVoiceClip,
  voiceButtonState,
  voiceClipLabel,
  voiceFailureMessage,
  type VoiceClip,
  type VoicePhase,
} from "./src/ui/phone-voice";
import {
  diffForTurn,
  revertBlockReason,
  revertSummary,
} from "./src/ui/phone-revert";
import {
  PET_DEFAULT_POSITION,
  petLabel,
  petNormalizedPosition,
  petNeedsSpritesheet,
  petPhaseForStatus,
  petStatusFromActivity,
  type PetCatalogEntry,
  type PetStatus,
} from "./src/ui/pet-atlas";
import { PetCompanion, PetPane } from "./src/ui/pet-view";
import {
  findModel,
  opencodePickerItems,
  opencodeVariantItems,
  type OpencodeModelOption,
} from "./src/ui/phone-opencode";
import { PI_EFFORT_ITEMS, piPickerItems, type PiModelOption } from "./src/ui/phone-pi";
import {
  goalChip,
  goalIsResumable,
  goalStatusLabel,
  goalUsageSummary,
  parseGoalBudget,
  type PhoneThreadGoal,
} from "./src/ui/phone-goal";
import {
  pluginMatchesQuery,
  resolveMentionTokens,
  skillLabel,
  type PhoneMentionSelection,
  type PhonePlugin,
  type PhoneSkill,
} from "./src/ui/phone-mentions";
import {
  fileMatchDetail,
  fileMatchLabel,
  fileQueryFor,
  insertFileMention,
  type PhoneFileMatch,
} from "./src/ui/phone-files";
import { ACCESS_MODE_OPTIONS, accessModeLabel, type PhoneAccessMode } from "./src/ui/phone-access";
import { rateLimitRowSummary } from "./src/ui/phone-usage";
import { threadIdFromLink } from "./src/ui/phone-links";
import type { PhoneUiController, PhoneUiSnapshot } from "./src/ui/phone-controller";
import type { PhoneConnectionState } from "./src/client/phone-session";
import type { TrustedMacRecord } from "./src/client/profile";
import type { PhoneComposerDefaults } from "./src/ui/phone-controller";
import { revokeSummary } from "./src/bridge/trusted-devices";
import type { TrustedDeviceRow } from "./src/bridge/trusted-devices";
import {
  accountRows,
  bridgeDetailRows,
  recentLogLines,
  shortSessionId,
  stampLogLine,
  summarizeConnection,
  summarizePairingPayload,
  readTurnId,
  threadMessageLines,
} from "./src/ui/state";
import type {
  AccountRow,
  BridgeSnapshot,
  ConnectionTone,
  DetailRow,
  ThreadMessageLine,
  ThreadSummary,
} from "./src/ui/state";

type Screen = "bridge" | "chats" | "tools" | "settings";

const SCREENS: { id: Screen; label: string }[] = [
  { id: "bridge", label: "Bridge" },
  { id: "chats", label: "Chats" },
  { id: "tools", label: "Tools" },
  { id: "settings", label: "Settings" },
];

const MODEL_ITEMS = [
  { value: "gpt-5.4", title: "gpt-5.4" },
  { value: "gpt-5.4-mini", title: "gpt-5.4-mini" },
  { value: "gpt-5.1-codex", title: "gpt-5.1-codex" },
  { value: "gpt-5.1-codex-mini", title: "gpt-5.1-codex-mini" },
];

const ACCESS_ITEMS = ACCESS_MODE_OPTIONS.map((option) => ({ value: option.value, title: option.label }));

const EFFORT_ITEMS = [
  { value: "low", title: "low" },
  { value: "medium", title: "medium" },
  { value: "high", title: "high" },
];

/** Picker rows: the Mac's catalog when it has arrived, else the built-in list. */
function modelPickerItems(models: PhoneModelOption[]): { value: string; title: string }[] {
  if (!models.length) return MODEL_ITEMS;
  return models.map((model) => ({
    value: model.id,
    title: model.displayName || model.model,
  }));
}

function effortPickerItems(models: PhoneModelOption[], modelId: string): { value: string; title: string }[] {
  if (!models.length) return EFFORT_ITEMS;
  return effortChoices(models, modelId).map((effort) => ({ value: effort, title: effort }));
}

const PHONE_SCREENS: { id: Screen; label: string }[] = [
  { id: "bridge", label: "Pair" },
  { id: "chats", label: "Tasks" },
  { id: "tools", label: "Tools" },
  { id: "settings", label: "Account" },
];

type Role = "mac" | "phone";

/** Maps the phone connection state onto the shared pill tones. */
function phoneTone(state: PhoneConnectionState): { label: string; tone: ConnectionTone } {
  switch (state) {
    case "encrypted":
      return { label: "End-to-end encrypted", tone: "live" };
    case "handshaking":
    case "resolving":
      return { label: "Secure handshake in progress", tone: "handshake" };
    case "reconnecting":
      return { label: "Reconnecting securely", tone: "reconnecting" };
    case "unpaired":
      return { label: "Mac offline", tone: "offline" };
    case "failed":
      return { label: "Connection failed", tone: "blocked" };
    default:
      return { label: "Not paired", tone: "offline" };
  }
}

const TONE_CLASS: Record<ConnectionTone, string> = {
  live: "bg-emerald-500/15 text-emerald-600",
  handshake: "bg-amber-500/15 text-amber-600",
  reconnecting: "bg-amber-500/15 text-amber-600",
  offline: "bg-muted text-muted-foreground",
  blocked: "bg-rose-500/15 text-rose-600",
};

const ROW_TONE_CLASS: Record<DetailRow["tone"], string> = {
  neutral: "text-foreground",
  good: "text-emerald-600",
  warn: "text-amber-600",
};

function now(): number {
  return Date.now();
}

function card(title: string, subtitle: string | null, content: JSX.Element) {
  return (
    <View class="gap-3 rounded-(--radius) border border-border bg-card p-4">
      <View class="gap-0.5">
        <Text class="text-sm font-semibold text-card-foreground">{title}</Text>
        {subtitle ? <Text class="text-xs text-muted-foreground">{subtitle}</Text> : null}
      </View>
      {content}
    </View>
  );
}

function StatusPill(props: { label: string; tone: ConnectionTone }) {
  return (
    <View class={`rounded-full px-2.5 py-1 ${TONE_CLASS[props.tone]}`}>
      <Text class="text-xs font-medium">{props.label}</Text>
    </View>
  );
}

function DetailList(props: { rows: DetailRow[] }) {
  return (
    <View class="gap-2">
      {props.rows.map((row) => (
        <View class="flex-row items-center justify-between gap-3">
          <Text class="text-xs text-muted-foreground">{row.label}</Text>
          <Text class={`text-xs ${ROW_TONE_CLASS[row.tone]} ${row.mono ? "font-mono" : ""}`}>
            {row.value}
          </Text>
        </View>
      ))}
    </View>
  );
}

function NavButton(props: { label: string; active: boolean; onPress: () => void }) {
  return (
    <View
      role="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class={`rounded-(--radius) px-3 py-1.5 ${props.active ? "bg-primary" : "bg-muted"}`}
    >
      <Text class={`text-sm ${props.active ? "text-primary-foreground" : "text-muted-foreground"}`}>
        {props.label}
      </Text>
    </View>
  );
}

function ActionButton(props: { label: string; onPress: () => void; disabled?: boolean; active?: boolean }) {
  return (
    <Button
      disabled={props.disabled === true}
      onPress={props.onPress}
      class={
        props.active === false
          ? "rounded-(--radius) bg-muted px-3 py-1.5"
          : "rounded-(--radius) bg-primary px-3 py-1.5"
      }
    >
      <Text class={props.active === false ? "text-sm text-foreground" : "text-sm text-primary-foreground"}>
        {props.label}
      </Text>
    </Button>
  );
}

function App() {
  const screen = signal<Screen>("bridge");
  const controller = signal<BridgeController | null>(null);
  const snapshot = signal<BridgeSnapshot>({ connectionStatus: "idle", encrypted: false });
  const pairingText = signal("");
  const log = signal<string[]>([]);
  const threads = signal<ThreadSummary[]>([]);
  const selectedThread = signal<{ id: string; title: string; lines: ThreadMessageLine[] } | null>(null);
  const promptDraft = signal("");
  const lastTurnId = signal<string | null>(null);
  const account = signal<AccountRow[]>([]);
  const notice = signal<string | null>(null);
  const busy = signal(false);
  const settingsDraft = signal<BridgeControllerSettings>({
    relayUrl: "",
    sessionId: "",
    displayName: "",
    workspaceDir: null,
  });
  const savedFlash = signal<string | null>(null);
  const hostIsMobile = platform.name === "ios" || platform.name === "android";
  const role = signal<Role>(hostIsMobile ? "phone" : "mac");
  const phone = signal<PhoneUiController | null>(null);
  const phoneSnapshot = signal<PhoneUiSnapshot>({
    state: "idle",
    displayName: null,
    relayUrl: null,
    sessionId: null,
    lastError: null,
    pairingPaste: null,
    scanNotice: null,
  });
  const phonePaste = signal("");
  const phoneThreads = signal<ThreadSummary[]>([]);
  /** Rows this phone already follows, so follows can be dropped when they scroll off. */
  let previouslyFollowed = new Set<string>();
  /** True while the Mac holds an older page of this task's turns. */
  const phoneHasOlder = signal(false);
  // How full the open task's context is; the composer shows it as a thin bar.
  const phoneContext = signal<ContextUsage | null>(null);
  /** Branches of the open task's checkout, for switching without leaving the task. */
  const phoneBranchPicker = signal<BranchPickerRow | null>(null);
  const phoneNewBranch = signal("");
  const phoneSelected = signal<{
    id: string;
    title: string;
    rows: PhoneMessageRow[];
    plan: PhonePlanRow[];
    status: string;
    settings: Array<{ label: string; value: string }>;
    /** The project checkout this task runs in, for a worktree fork. */
    cwd: string | null;
    /** `+12 −3 · 2 changes` for what this task changed since its last push. */
    changes: string | null;
    /** The turn whose diff the revert button would undo, when one is captured. */
    revertTurnId: string | null;
    revertDiff: string;
  } | null>(null);
  const phoneSearch = signal("");
  /** Activity / Projects / Chats, the three sidebar presentations. */
  const phoneGroupMode = signal<"activity" | "projects" | "chats">("projects");
  /** Pinned task ids, restored from the phone profile when the list loads. */
  const phonePinned = signal<string[]>([]);
  /** Every Mac this phone trusts, so the phone can drive more than one machine. */
  const phoneMacs = signal<TrustedMacRecord[]>([]);
  /** Per-Mac nickname drafts, keyed by device id; empty means "use its own name". */
  const phoneMacNicknames = signal<Record<string, string>>({});
  /** The last diagnostics blob copied, shown so a user can read it before pasting. */
  const phoneDiagnostics = signal("");
  const phoneActiveMac = signal<string | null>(null);
  /** Archived tasks, loaded on demand the way the iPhone's archived screen is. */
  const phoneArchived = signal<boolean>(false);
  const phoneArchivedRows = signal<ThreadSummary[]>([]);
  /** Repo the worktree cleanup card acts on, plus the rows it last listed. */
  const worktreeCwd = signal<string>("");
  const worktreeRows = signal<WorktreeRow[]>([]);
  /** Phones this Mac trusts; removing one revokes its pairing. */
  const pairedDevices = signal<TrustedDeviceRow[]>([]);
  const phoneSteer = signal("");
  const phoneModel = signal("");
  const phoneEffort = signal("");
  // Composer runtime choices the iPhone app exposes: Codex Fast mode and plan mode.
  const phoneFastMode = signal(false);
  const phonePlanMode = signal(false);
  const phonePlanAvailable = signal(true);
  const phoneSkills = signal<PhoneSkill[]>([]);
  const phonePlugins = signal<PhonePlugin[]>([]);
  const phoneMentionQuery = signal("");
  const phoneFileMatches = signal<PhoneFileMatch[]>([]);
  const phoneFile = signal<{ header: string; text: string; footer: string; path: string } | null>(null);
  const phoneFileMemos = new Map<string, { ifByteLength: number; ifMtimeMs?: number }>();
  const phoneImageView = signal<{ path: string; caption: string; dataUrl: string } | null>(null);
  const phoneImageMemos = new Map<
    string,
    { ifByteLength: number; ifMtimeMs?: number; ifPreviewMaxPixelDimension?: number }
  >();
  const phonePlanSupported = signal(true);
  // The Mac's live `model/list`; empty until the first task opens, so the
  // picker falls back to the built-in list until the catalog arrives.
  const phoneModels = signal<PhoneModelOption[]>([]);
  // Runtime permissions travel with the task, so the picker follows the open one.
  const phoneAccess = signal<PhoneAccessMode>("on-request");
  const phoneRename = signal("");
/** The task row whose actions are open, and the row being renamed inline. */
const phoneRowMenu = signal("");
const phoneRowRename = signal("");
/** Managed checkouts for the open task, read from the Mac on demand. */
const phoneWorktrees = signal<WorktreeRow[]>([]);
const phoneWorktreeBranch = signal("");
/** The new-task card in the phone sidebar, and the folder it will start in. */
const phoneNewTask = signal(false);
const phoneNewCwd = signal("");
/** The Mac folder picker, opened from the new-task card. */
const phoneFolderOpen = signal(false);
const phoneFolderListing = signal<FolderListing | null>(null);
const phoneQuickFolders = signal<QuickFolder[]>([]);
const phoneFolderQuery = signal("");
const phoneNewFolder = signal("");
  // The persisted goal the Mac owns, mirrored here so the chip survives a refresh.
  const phoneReviewBranch = signal("");
  // A fork branch is a suggestion until the reader edits it.
  const phoneForkBranch = signal("");
  const phoneGoal = signal<PhoneThreadGoal | null>(null);
  const phoneGoalObjective = signal("");
  const phoneGoalBudget = signal("");
  const phoneGoalBusy = signal(false);
  const phonePrompt = signal("");
  /** The slash token under the caret, if the composer is mid-command. */
  const phoneSlashQuery = computed(() => slashCommandQuery(phonePrompt()));
  const phoneSlashChoices = computed(() => {
    const query = phoneSlashQuery();
    return query === null ? [] : slashCommandChoices(query);
  });
  const phoneImage = signal("");
  const phoneFeed = signal<Array<{ method: string; summary: string }>>([]);
  /** Follow-ups the bridge is holding until the running turn settles. */
  const phoneQueued = signal<string[]>([]);
  /** The folder the Tools screen's Git card runs in; empty means the open task's. */
  const phoneGitFolder = signal("");
  /** Which file's diff is open, as `${rowId}::${path}`; empty means all closed. */
  const phoneDiffOpen = signal<string>("");
  const phonePending = signal<Array<{ id: string; method: string; params: JsonValue }>>([]);
  const phoneAccountRows = signal<DetailRow[]>([]);
  const phoneAccountAlert = signal("");
  let accountRevisionSeen = 0;
  // Finishes that arrived while another task was open; the badge mirrors them.
  let unreadFinishes = 0;
  // Sign-in state: `idle` (nothing started), `pending` (a link is open in a
  // browser) or `done` (the call-back reached Codex on this visit).
  const phoneLoginLink = signal("");
  const phoneLoginState = signal<"idle" | "pending" | "done">("idle");
  const phoneLoginCallback = signal("");
  const phoneUsageRows = signal<DetailRow[]>([]);
  const phoneNotice = signal<string | null>(null);
  const phoneAnswer = signal("");
  // Which reasoning sections the reader opened, keyed `<rowId>#<sectionId>` so a
  // re-projected row keeps the sections it already had open.
  const phoneThinkingOpen = signal<string[]>([]);
  const agentStatus = signal<string | null>(null);
  const toolLines = signal<string[]>([]);
  const gitDiff = signal("");
  const voiceResult = signal("");
  const voiceAudio = signal("");
  const pushToken = signal("");
  // Phone-side tool state: git, shell, voice, pets and push, all driven over the E2EE channel.
  const phoneToolLines = signal<string[]>([]);
  const phoneGitDiff = signal("");
  const phoneCommitMessage = signal("");
  const phoneGitState = signal<PhoneGitStatus | null>(null);
  const phoneGitProgress = signal<string[]>([]);
  const phoneGitBusy = signal(false);
  const phoneTerminalStatus = signal("");
  const phonePushToken = signal("");
  const phonePushEnv = signal("development");
  const phoneVoiceResult = signal("");
  // Voice: nsh has no microphone, so the phone validates a clip the user picked
  // or pasted and lets the Mac upload it to ChatGPT.
  const phoneVoiceClip = signal<{ clip: VoiceClip; audioBase64: string } | null>(null);
  const phoneVoicePhase = signal<VoicePhase>("idle");
  // The Codex pet catalogue and the one on stage.
  const phonePets = signal<PetCatalogEntry[]>([]);
  const phonePetId = signal("");
  // Where the floating companion sits, restored from storage so it stays put.
  const petPosition = signal<{ normalizedX: number; normalizedY: number }>(PET_DEFAULT_POSITION);
  const petCompanion = signal(true);
  // OpenCode: its catalogue, the model a new task starts on, and the checkout.
  const phoneOpencodeModels = signal<OpencodeModelOption[]>([]);
  const phoneOpencodeModelId = signal("");
  const phoneOpencodeVariant = signal("");
  const phoneOpencodeCwd = signal("");
  const phonePiModels = signal<PiModelOption[]>([]);
  const phonePiModelId = signal("");
  const phonePiEffort = signal("");
  const phonePiCwd = signal("");
  const phoneLiveProblem = signal<string | null>(null);

  function refreshSnapshot(): void {
    const active = controller();
    if (!active) return;
    snapshot.set(active.snapshot());
    pairingText.set(active.pairingPayloadText());
    log.set(active.logLines());
    settingsDraft.set(active.settings());
    pairedDevices.set(active.trustedDevices());
  }

  /** Revokes one pairing and reports whether the phone was actually cut off. */
  async function forgetDevice(deviceId: string): Promise<void> {
    const active = controller();
    if (!active) return;
    busy.set(true);
    try {
      const outcome = await active.forgetTrustedDevice(deviceId);
      notice.set(revokeSummary(outcome));
      refreshSnapshot();
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function refreshThreads(): Promise<void> {
    const active = controller();
    if (!active) return;
    busy.set(true);
    try {
      threads.set(await active.listThreads());
      notice.set(null);
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function refreshAccount(): Promise<void> {
    const active = controller();
    if (!active) {
      account.set(accountRows(null));
      return;
    }
    try {
      account.set(accountRows(await active.request("account/read", { refreshToken: false })));
    } catch {
      account.set(accountRows(null));
    }
  }

  async function openThread(thread: ThreadSummary): Promise<void> {
    const active = controller();
    if (!active || !active.live) {
      selectedThread.set({ id: thread.id, title: thread.title, lines: [] });
      return;
    }
    active.rememberThread(thread.id, "mac");
    busy.set(true);
    try {
      const read = await active.request("thread/read", { threadId: thread.id });
      selectedThread.set({
        id: thread.id,
        title: thread.title,
        lines: threadMessageLines(read, 20),
      });
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function sendPrompt(): Promise<void> {
    const active = controller();
    const selected = selectedThread();
    const text = promptDraft().trim();
    if (!active || !selected) return;
    if (!text) {
      notice.set("Type what Codex should do first.");
      return;
    }
    if (!active.live) {
      notice.set("Sending needs the live bridge; this window is a preview.");
      return;
    }
    busy.set(true);
    try {
      const result = await active.request("turn/start", {
        threadId: selected.id,
        input: [{ type: "text", text }],
      } as unknown as JsonValue);
      lastTurnId.set(readTurnId(result));
      promptDraft.set("");
      notice.set(null);
      await openThread({ id: selected.id, title: selected.title } as ThreadSummary);
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function interruptTurn(): Promise<void> {
    const active = controller();
    const selected = selectedThread();
    if (!active || !selected || !active.live) {
      notice.set("Stopping a turn needs the live bridge.");
      return;
    }
    busy.set(true);
    try {
      const params: Record<string, unknown> = { threadId: selected.id };
      const turnId = lastTurnId();
      if (turnId) params.turnId = turnId;
      await active.request("turn/interrupt", params as unknown as JsonValue);
      notice.set("Interrupt requested.");
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function startTask(): Promise<void> {
    const active = controller();
    if (!active) return;
    if (!active.live) {
      notice.set("Starting a task needs the live bridge; this window is a preview.");
      return;
    }
    busy.set(true);
    try {
      const settings = active.settings();
      const params: Record<string, unknown> = {};
      if (settings.workspaceDir) params.cwd = settings.workspaceDir;
      await active.request("thread/start", params as unknown as JsonValue);
      await refreshThreads();
      notice.set("Started a fresh Codex task.");
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function copyPairing(): Promise<void> {
    try {
      await Clipboard.writeText(pairingText());
      notice.set("Pairing payload copied. Paste it into the iPhone app.");
    } catch {
      notice.set("Could not reach the clipboard; read the payload below.");
    }
  }

  async function saveSettings(): Promise<void> {
    const active = controller();
    if (!active) return;
    busy.set(true);
    try {
      await active.updateSettings(settingsDraft());
      refreshSnapshot();
      const flash = stampLogLine("settings applied", now());
      savedFlash.set(flash);
      notice.set(null);
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  function pushToolLine(message: string): void {
    toolLines.set([...toolLines().slice(-19), message]);
  }

  async function runBridgeMethod(method: string, params?: JsonValue): Promise<void> {
    const active = controller();
    if (!active) return;
    try {
      const result = await active.request(method, params);
      pushToolLine(`${method} → ${JSON.stringify(result).slice(0, 200)}`);
      if (method === "git/diff" && typeof (result as { patch?: unknown }).patch === "string") {
        gitDiff.set(String((result as { patch: string }).patch));
      }
      if (method === "voice/transcribe" && typeof (result as { text?: unknown }).text === "string") {
        voiceResult.set(String((result as { text: string }).text));
      }
    } catch (error) {
      pushToolLine(`${method} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Lists the Codex-managed worktrees under the repo in the card. */
  async function loadManagedWorktrees(): Promise<void> {
    const active = controller();
    if (!active) return;
    const cwd = worktreeCwd().trim();
    if (!cwd) {
      pushToolLine("Enter a repo path first — managed worktrees are listed per checkout.");
      return;
    }
    try {
      const result = await active.request("git/listManagedWorktrees", { cwd } as unknown as JsonValue);
      const rows = managedWorktreeRows(result);
      worktreeRows.set(rows);
      pushToolLine(`git/listManagedWorktrees → ${rows.length} worktree(s)`);
    } catch (error) {
      pushToolLine(
        `git/listManagedWorktrees failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Removes one managed worktree; dirty ones are refused with the reason. */
  async function removeManagedWorktree(path: string): Promise<void> {
    const active = controller();
    if (!active) return;
    const cwd = worktreeCwd().trim();
    if (!cwd) return;
    try {
      const result = await active.request("git/removeWorktreeSafely", {
        cwd,
        worktreePath: path,
      } as unknown as JsonValue);
      worktreeRows.set(worktreeRows().filter((row) => row.path !== path));
      pushToolLine(worktreeRemovedNotice(result));
    } catch (error) {
      pushToolLine(`remove failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function transcribeVoice(): Promise<void> {
    const active = controller();
    if (!active) return;
    const audio = voiceAudio().trim();
    if (!audio) {
      pushToolLine("Paste base64 WAV (24 kHz mono) or M4A first.");
      return;
    }
    await runBridgeMethod("voice/transcribe", {
      audioBase64: audio,
      mimeType: audio.startsWith("data:audio/mp4") ? "audio/mp4" : "audio/wav",
      sampleRateHz: 24000,
      durationMs: 1000,
    });
  }

  async function registerPush(): Promise<void> {
    const token = pushToken().trim();
    if (!token) {
      pushToolLine("Paste the APNs device token first.");
      return;
    }
    await runBridgeMethod("notifications/push/register", { deviceToken: token, alertsEnabled: true });
  }

  async function refreshAgent(): Promise<void> {
    const active = controller();
    if (!active) return;
    try {
      const status = await active.launchAgent();
      agentStatus.set(`${status.installed ? "Installed" : "Not installed"} · ${status.detail}`);
    } catch (error) {
      agentStatus.set(error instanceof Error ? error.message : String(error));
    }
  }

  async function installAgent(): Promise<void> {
    const active = controller();
    if (!active) return;
    try {
      const status = await active.installLaunchAgent();
      agentStatus.set(`${status.installed ? "Installed" : "Not installed"} · ${status.detail}`);
    } catch (error) {
      agentStatus.set(error instanceof Error ? error.message : String(error));
    }
  }

  async function removeAgent(): Promise<void> {
    const active = controller();
    if (!active) return;
    try {
      const status = await active.removeLaunchAgent();
      agentStatus.set(`${status.installed ? "Installed" : "Not installed"} · ${status.detail}`);
    } catch (error) {
      agentStatus.set(error instanceof Error ? error.message : String(error));
    }
  }

  async function restartBridge(): Promise<void> {
    const active = controller();
    if (!active) return;
    busy.set(true);
    try {
      await active.restart();
      refreshSnapshot();
      notice.set("The bridge restarted with a fresh five-minute pairing window.");
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  function refreshPhone(): void {
    const active = phone();
    if (!active) return;
    phoneSnapshot.set(active.snapshot());
    phoneMacs.set(active.trustedMacs());
    phoneActiveMac.set(active.activeMacId());
    phoneAlertsEnabled.set(active.alertsEnabled());
    phoneAppearance.set(active.appearance());
    refreshPhoneDefaults();
  }

  /** The banner announcing a turn that settled while the phone was in view. */
  const phoneBanner = signal<FinishBanner | null>(null);

  /** The Mac shell's readable output, refreshed as it streams. */
  const phoneTerminalText = signal<string>("");
  /** The command line waiting to be sent. */
  const phoneTerminalDraft = signal<string>("");

  /** What the Mac reports about its own bridge build. */
  const phoneBridge = signal<PhoneBridgeInfo | null>(null);

  /** Text size and row tint for the timeline. */
  const phoneAppearance = signal<PhoneAppearance>(defaultPhoneAppearance());

  /** Whether a finished turn may raise a system alert (phone-side preference). */
  const phoneAlertsEnabled = signal<boolean>(true);

  /** The composer defaults this phone applies to tasks with no stored settings. */
  const phoneComposerDefaults = signal<PhoneComposerDefaults>({
    model: "",
    effort: "",
    serviceTier: "default",
    accessMode: "on-request",
  });
  /** Model and effort typed for the composer defaults, before Save. */
  const phoneDefaultsDraft = signal<{ model: string; effort: string }>({ model: "", effort: "" });

  /** Reads the composer defaults and seeds the draft from them. */
  function refreshPhoneDefaults(): void {
    const active = phone();
    if (!active) return;
    const defaults = active.composerDefaults();
    phoneComposerDefaults.set(defaults);
    phoneDefaultsDraft.set({ model: defaults.model, effort: defaults.effort });
  }

  /** Saves one composer-default field; the Mac does not store these. */
  async function savePhoneDefaults(patch: Partial<PhoneComposerDefaults>): Promise<void> {
    const active = phone();
    if (!active) return;
    try {
      const next = await active.setComposerDefaults(patch);
      phoneComposerDefaults.set(next);
      phoneNotice.set("Saved the defaults new tasks start from.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    }
  }

  /** Re-reads the shell buffer the controller keeps. */
  function refreshPhoneTerminal(): void {
    const active = phone();
    phoneTerminalText.set(active ? terminalViewLines(active.terminalOutput()) : "");
  }

  async function startPhoneTerminal(): Promise<void> {
    const active = phone();
    if (!active) return;
    busy.set(true);
    try {
      await active.startTerminal();
      refreshPhoneTerminal();
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /**
   * Sends the drafted line. Starting the shell first is deliberate: the first
   * command a phone types is usually the reason it opened the terminal at all.
   */
  async function sendPhoneTerminal(): Promise<void> {
    const active = phone();
    const command = phoneTerminalDraft().trim();
    if (!active || !command) return;
    busy.set(true);
    try {
      await active.sendTerminalCommand(command);
      phoneTerminalDraft.set("");
      refreshPhoneTerminal();
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function stopPhoneTerminal(): Promise<void> {
    const active = phone();
    if (!active) return;
    try {
      await active.stopTerminal();
      refreshPhoneTerminal();
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    }
  }

  function clearPhoneTerminal(): void {
    phone()?.clearTerminal();
    refreshPhoneTerminal();
  }

  /**
   * Asks the Mac to update itself. The bridge answers with either a restart or
   * the command to run, and both are worth showing verbatim.
   */
  async function updatePhoneBridge(): Promise<void> {
    try {
      const reply = await runPhoneMethod("desktop/bridge/updateAndRestart", {});
      const reason =
        isJsonObject(reply) && typeof reply.reason === "string" ? reply.reason : "No update was applied.";
      phoneNotice.set(reason);
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    }
  }

  /** Saves a piece of the appearance and re-reads the stored value. */
  async function setPhoneAppearance(patch: Partial<PhoneAppearance>): Promise<void> {
    const active = phone();
    if (!active) return;
    phoneAppearance.set(await active.setAppearance(patch));
  }

  /** Turns completion alerts on or off, here and on the Mac's register call. */
  async function togglePhoneAlerts(): Promise<void> {
    const active = phone();
    if (!active) return;
    try {
      const enabled = await active.setAlertsEnabled(!phoneAlertsEnabled());
      phoneAlertsEnabled.set(enabled);
      phoneNotice.set(enabled ? "Completion alerts are on." : "Completion alerts are off.");
      // The Mac keeps an alerts flag per registration, so it is re-sent.
      if (phonePushToken().trim()) await registerPhonePushToken();
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    }
  }

  /** Points the phone at another trusted Mac and reconnects to it. */
  async function switchPhoneMac(macDeviceId: string): Promise<void> {
    const active = phone();
    if (!active) return;
    busy.set(true);
    phoneNotice.set(null);
    try {
      const result = await active.switchToMac(macDeviceId);
      phoneNotice.set(result.message);
      refreshPhone();
      await refreshPhoneThreads(true);
      await refreshPhoneAccount();
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /**
   * Renames a Mac on this phone. The nickname is only stored here: the Mac keeps
   * announcing its own name, and clearing the field puts that name back.
   */
  async function renamePhoneMac(macDeviceId: string): Promise<void> {
    const active = phone();
    if (!active) return;
    const draft = (phoneMacNicknames()[macDeviceId] ?? "").trim();
    busy.set(true);
    try {
      await active.renameMac(macDeviceId, draft);
      phoneNotice.set(draft ? `Renamed that Mac to ${draft} on this phone.` : "That Mac uses its own name again.");
      phoneMacNicknames.set({ ...phoneMacNicknames(), [macDeviceId]: "" });
      refreshPhone();
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Forgets a Mac on this phone; the Mac keeps trusting the phone until removed there. */
  async function forgetPhoneMac(macDeviceId: string): Promise<void> {
    const active = phone();
    if (!active) return;
    busy.set(true);
    try {
      await active.forgetMac(macDeviceId);
      phoneNotice.set("Removed that Mac from this phone. Pair it again to reconnect.");
      refreshPhone();
      await refreshPhoneThreads(true);
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function refreshPhoneThreads(force = false): Promise<void> {
    const active = phone();
    if (!active) return;
    if (!force && active.snapshot().state !== "encrypted") return;
    try {
      const threads = await active.listThreads();
      phoneThreads.set(threads);
      phonePinned.set(active.pinnedThreadIds());
      void syncPhoneActivity(threads);
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    }
  }

  async function refreshPhoneAccount(): Promise<void> {
    const active = phone();
    if (!active || active.snapshot().state !== "encrypted") return;
    try {
      const rows = await active.accountLines();
      phoneAccountAlert.set(active.lastAccountAlerts()[0] ?? "");
      phoneAccountRows.set(rows.map((row) => ({ label: row.label, value: row.value, mono: false, tone: "neutral" as const })));
    } catch {
      phoneAccountRows.set(accountRows(null).map((row) => ({ ...row, mono: false, tone: "neutral" as const })));
    }
    try {
      phoneBridge.set(await active.bridgeInfo());
    } catch {
      phoneBridge.set(null);
    }
    // The sign-in link outlives a reconnect, so the panel re-reads it here too.
    syncPhoneLogin();
    await refreshPhoneUsage();
  }

  /** Mirrors the controller's sign-in state into the Account panel's signals. */
  function syncPhoneLogin(): void {
    const active = phone();
    const login = active?.pendingGptLogin() ?? null;
    phoneLoginLink.set(login?.authUrl ?? "");
    phoneLoginState.set(login ? "pending" : phoneLoginState() === "done" ? "done" : "idle");
  }

  /** `account/login/start`: the phone opens the browser itself. */
  async function startPhoneLogin(): Promise<void> {
    const active = phone();
    if (!active) return;
    busy.set(true);
    try {
      const started = await active.startGptLogin();
      phoneLoginLink.set(started.authUrl);
      phoneLoginState.set("pending");
      phoneNotice.set("Sign-in started. Finish it in the browser.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Asks the Mac to open its own browser on the same link. */
  async function startPhoneLoginOnMac(): Promise<void> {
    const active = phone();
    if (!active) return;
    busy.set(true);
    try {
      const started = await active.startGptLoginOnMac();
      phoneLoginLink.set(started.authUrl);
      phoneLoginState.set("pending");
      phoneNotice.set("Codex opened the sign-in page on the Mac.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function cancelPhoneLogin(): Promise<void> {
    const active = phone();
    if (!active) return;
    busy.set(true);
    try {
      await active.cancelGptLogin();
      phoneLoginLink.set("");
      phoneLoginState.set("idle");
      phoneLoginCallback.set("");
      phoneNotice.set("Sign-in cancelled.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Hands a pasted `phodex://auth/gpt/callback?code=…` link to Codex. */
  async function completePhoneLogin(): Promise<void> {
    const active = phone();
    const link = phoneLoginCallback().trim();
    if (!active) return;
    if (!link) {
      phoneNotice.set("Paste the browser call-back link first.");
      return;
    }
    busy.set(true);
    try {
      await active.completeGptLogin(link);
      phoneLoginCallback.set("");
      phoneLoginLink.set("");
      phoneLoginState.set("done");
      phoneNotice.set("Signed in.");
      await refreshPhoneAccount();
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Opens the pending sign-in URL in this phone's browser. */
  async function openPhoneLoginLink(): Promise<void> {
    const link = phoneLoginLink();
    if (!link) return;
    try {
      const result = await openUrl(link);
      phoneNotice.set(result.opened ? "Opened the sign-in page." : "No browser took that link.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    }
  }

  async function copyPhoneLoginLink(): Promise<void> {
    const link = phoneLoginLink();
    if (!link) return;
    await Clipboard.writeText(link);
    phoneNotice.set("Sign-in link copied.");
  }

  /** What a bug report needs: versions, ids shortened, and no session token. */
  function phoneDiagnosticsText(): string {
    const record = phone()?.profileRecord();
    const bridge = phoneBridge() ?? bridgeInfoFrom(null);
    return diagnosticsReport({
      appVersion: APP_VERSION,
      platform: platform.name,
      connectionState: phoneSnapshot().state,
      phoneDeviceId: record?.phoneDeviceId ?? null,
      macDeviceId: record?.trustedMac?.macDeviceId ?? null,
      macDisplayName: phoneSnapshot().displayName,
      bridgeVersion: bridge.bridgeVersion,
      codexTransportMode: bridge.transportMode,
      relayUrl: phoneSnapshot().relayUrl,
      trustedMacCount: phoneMacs().length,
      lastError: phoneSnapshot().lastError,
    });
  }

  async function copyPhoneDiagnostics(): Promise<void> {
    const text = phoneDiagnosticsText();
    phoneDiagnostics.set(text);
    await Clipboard.writeText(text);
    phoneNotice.set("Diagnostics copied.");
  }

  /** Live activity word for one row, mirrored from the bridge's pushes. */
  function phoneActivityLabel(threadId: string): string | null {
    const active = phone();
    if (!active) return null;
    return activityBadge(active.activity(threadId));
  }

  /** The sidebar's sort key for one row, from what the bridge last pushed. */
  function phoneSidebarBadge(threadId: string) {
    const active = phone();
    return sidebarBadgeFromActivity(active ? active.activity(threadId) : null);
  }

  /**
   * What the task card draws: one flat activity list, or the grouped sidebar
   * with a Pinned section, project sections and projectless chats.
   */
  function phoneSidebarSections(): Array<{ id: string; label: string; rows: PhoneTaskRow[] }> {
    const rows = phoneTaskRows(phoneThreads(), phoneSearch(), phoneActivityLabel);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const visible = phoneThreads().filter((thread) => byId.has(thread.id));
    const mode = phoneGroupMode();
    const mode_ = mode === "activity" ? null : mode;
    if (mode_ === null) {
      const ordered = sidebarActivityThreads(visible, phoneSidebarBadge);
      return ordered.length
        ? [
            {
              id: "activity",
              label: "All activity",
              rows: ordered.map((thread) => byId.get(thread.id) as PhoneTaskRow),
            },
          ]
        : [];
    }
    return sidebarThreadGroups(visible, {
      pinnedThreadIds: phonePinned(),
      scope: mode_,
      badgeOf: phoneSidebarBadge,
    }).map((group) => ({
      id: group.id,
      label: group.label,
      rows: group.threads.map((thread) => byId.get(thread.id) as PhoneTaskRow),
    }));
  }

  /** The folders the loaded tasks already live in, newest row first. */
  function phoneProjectFolders(): string[] {
    const seen: string[] = [];
    for (const thread of phoneThreads()) {
      const cwd = (thread.cwd ?? "").trim();
      if (cwd && !seen.includes(cwd)) seen.push(cwd);
    }
    return seen;
  }

  /**
   * The Mac's home folder, learned from its own shortcuts. The phone never
   * assumes a user name, and paths stay fully qualified until it knows one.
   */
  function phoneHomeDir(): string | null {
    const home = phoneQuickFolders().find((folder) => folder.id === "home");
    return home ? home.path : null;
  }

  /** Opens the Mac's folder picker, starting wherever the card already points. */
  async function openPhoneFolderPicker(): Promise<void> {
    const active = phone();
    if (!active) return;
    phoneFolderOpen.set(true);
    phoneFolderQuery.set("");
    phoneNewFolder.set("");
    busy.set(true);
    try {
      const [folders, listing] = await Promise.all([
        active.quickFolders(),
        active.browseFolders(phoneNewCwd().trim() || null),
      ]);
      phoneQuickFolders.set(folders);
      phoneFolderListing.set(listing);
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Walks the picker into `path` (or back up, when it is the parent). */
  async function browsePhoneFolder(path: string): Promise<void> {
    const active = phone();
    if (!active) return;
    busy.set(true);
    try {
      phoneFolderListing.set(await active.browseFolders(path));
      phoneFolderQuery.set("");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Makes a folder in the one the picker is showing, and goes into it. */
  async function createPhoneFolder(): Promise<void> {
    const active = phone();
    const listing = phoneFolderListing();
    const name = phoneNewFolder().trim();
    if (!active || !listing) return;
    if (!name) {
      phoneNotice.set("Name the folder first.");
      return;
    }
    busy.set(true);
    try {
      const created = await active.createFolder(listing.path, name);
      phoneNewFolder.set("");
      phoneNotice.set(`Made ${created} on the Mac.`);
      phoneFolderListing.set(await active.browseFolders(created));
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Starts a new Codex task on the Mac and opens it here. */
  async function startPhoneTask(): Promise<void> {
    const active = phone();
    if (!active) return;
    const cwd = phoneNewCwd().trim();
    busy.set(true);
    try {
      const created = await active.startThread(cwd ? { cwd } : undefined);
      if (!created.threadId) {
        phoneNotice.set("The Mac did not report the new task.");
        return;
      }
      phoneNewTask.set(false);
      phoneNewCwd.set("");
      phoneFolderOpen.set(false);
      await refreshPhoneThreads(true);
      await openPhoneThread({ id: created.threadId, title: created.title });
      phoneNotice.set(`Started ${created.title ?? created.threadId}.`);
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Copies a task's session id, the handle the Mac's logs and threads use. */
  async function copyPhoneSessionId(threadId: string): Promise<void> {
    await Clipboard.writeText(threadId);
    phoneNotice.set("Session id copied.");
  }

  /** What the list says when it has nothing to draw, or null when it has rows. */
  function phoneTaskEmptyState() {
    const active = phone();
    return taskListEmptyState({
      hasThreads: phoneThreads().length > 0,
      query: phoneSearch(),
      paired: !!active && active.snapshot().state !== "idle",
    });
  }

  /** Pins a task to the top section, or drops it; the list is stored on the phone. */
  async function togglePhonePin(threadId: string): Promise<void> {
    const active = phone();
    if (!active) return;
    try {
      const pinned = await active.togglePinnedThread(threadId);
      phonePinned.set(active.pinnedThreadIds());
      notice.set(pinned ? "Pinned to the top of the sidebar." : "Unpinned from the sidebar.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Follows every task the list shows so the bridge only pushes activity for
   * rows this phone can actually see.
   */
  /** Shows or hides the archived list, loading it the first time it is opened. */
  async function toggleArchived(): Promise<void> {
    if (phoneArchived()) {
      phoneArchived.set(false);
      return;
    }
    const active = phone();
    if (!active) return;
    phoneArchived.set(true);
    busy.set(true);
    try {
      phoneArchivedRows.set(await active.listArchivedThreads());
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Restores an archived task and drops it from the archived list. */
  async function restoreArchivedThread(threadId: string): Promise<void> {
    const active = phone();
    if (!active) return;
    busy.set(true);
    try {
      await active.archiveThread(threadId, false);
      phoneArchivedRows.set(phoneArchivedRows().filter((row) => row.id !== threadId));
      notice.set("Restored to the sidebar.");
      await refreshPhoneThreads();
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function syncPhoneActivity(threads: ThreadSummary[]): Promise<void> {
    const active = phone();
    if (!active || active.snapshot().state !== "encrypted") return;
    const wanted = new Set(threads.map((thread) => thread.id));
    for (const threadId of wanted) {
      try {
        await active.followActivity(threadId);
      } catch {
        // A task that vanished mid-listing stops reporting; the next refresh fixes it.
      }
    }
    for (const threadId of previouslyFollowed) {
      if (wanted.has(threadId)) continue;
      await active.unfollowActivity(threadId);
    }
    previouslyFollowed = wanted;
  }

  /** The status sheet's usage rows, read through the Mac bridge. */
  async function refreshPhoneUsage(): Promise<void> {
    const active = phone();
    if (!active || active.snapshot().state !== "encrypted") return;
    try {
      const rows = await active.rateLimits();
      phoneUsageRows.set(
        rows.map((row) => ({
          label: row.label,
          value: rateLimitRowSummary(row, Date.now()),
          mono: false,
          tone: row.window.usedPercent >= 90 ? ("warn" as const) : ("neutral" as const),
        }))
      );
    } catch (error) {
      phoneUsageRows.set([
        {
          label: "Usage",
          value: error instanceof Error ? error.message : String(error),
          mono: false,
          tone: "warn",
        },
      ]);
    }
  }

  function pushPhoneToolLine(message: string): void {
    phoneToolLines.set([...phoneToolLines().slice(-19), message]);
  }

  /** `terminal/status` and `terminal/*` replies, so the shell row shows its state. */
  function refreshPhoneTerminalStatus(): void {
    void runPhoneMethod("terminal/status", {}).then((reply) => {
      const record = reply && typeof reply === "object" ? (reply as Record<string, JsonValue>) : null;
      const result = record && record.result && typeof record.result === "object"
        ? (record.result as Record<string, JsonValue>)
        : record;
      const running = Boolean(result?.running);
      const chars = typeof result?.bufferedChars === "number" ? result.bufferedChars : 0;
      const shell = typeof result?.shell === "string" ? result.shell : "";
      phoneTerminalStatus.set(
        running ? `${shell || "shell"} · running · ${chars} chars buffered` : "No shell running on the Mac."
      );
    });
  }

  function requirePhoneLink(task: string): PhoneUiController | null {
    const active = phone();
    if (!active) return null;
    if (active.snapshot().state !== "encrypted") {
      pushPhoneToolLine(`${task} needs an encrypted link — pair with the Mac first.`);
      return null;
    }
    return active;
  }

  /** Runs a bridge-owned method over the phone's E2EE channel and logs the reply. */
  async function runPhoneMethod(method: string, params?: JsonValue): Promise<JsonValue | null> {
    const active = requirePhoneLink(method);
    if (!active) return null;
    try {
      const result = await active.request(method, params);
      const text = JSON.stringify(result ?? null);
      pushPhoneToolLine(`${method} → ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`);
      const record = (result ?? null) as Record<string, unknown> | null;
      if (method === "git/diff" && typeof record?.patch === "string") {
        phoneGitDiff.set(record.patch);
      }
      if (method === "voice/transcribe" && typeof record?.text === "string") {
        phoneVoiceResult.set(record.text);
      }
      return result;
    } catch (error) {
      pushPhoneToolLine(`${method} failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** The folder a Tools-screen Git call runs in: the typed one, else the open task's. */
  function phoneGitTarget(): string {
    return phoneGitFolder().trim() || phoneGitCwd();
  }

  /** Runs one `git/*` method in the chosen folder, with the folder actually sent. */
  async function runPhoneGit(method: string): Promise<void> {
    const cwd = phoneGitTarget();
    if (!cwd) {
      pushPhoneToolLine("Open a task or type a folder on the Mac first.");
      return;
    }
    await runPhoneMethod(method, { cwd });
  }

  async function commitFromPhone(): Promise<void> {
    const message = phoneCommitMessage().trim();
    if (!message) {
      pushPhoneToolLine("Type a commit message first.");
      return;
    }
    const cwd = phoneGitTarget();
    if (!cwd) {
      pushPhoneToolLine("Open a task or type a folder on the Mac first.");
      return;
    }
    await runPhoneMethod("git/commit", { cwd, message });
  }

  /** The repo the open task lives in: the Mac's repo root once known, else its cwd. */
  function phoneGitCwd(): string {
    const open = phoneSelected();
    if (!open) return "";
    const status = phoneGitState();
    return status?.repoRoot || modelThreadCwd(open.id) || "";
  }

  async function refreshPhoneGit(): Promise<void> {
    const active = phone();
    const cwd = phoneGitCwd() || modelThreadCwd(phoneSelected()?.id ?? "");
    if (!active) return;
    try {
      const status = await active.gitStatus(cwd);
      phoneGitState.set(status);
    } catch (error) {
      phoneNotice.set(`Git status failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Managed checkouts under the open task's project, as the Mac reports them. */
  async function refreshPhoneWorktrees(): Promise<void> {
    const active = phone();
    const open = phoneSelected();
    if (!active || !open) return;
    const cwd = phoneGitCwd() || modelThreadCwd(open.id);
    try {
      const value = await active.request("git/listManagedWorktrees", { cwd } as unknown as JsonValue);
      phoneWorktrees.set(managedWorktreeRows(value));
    } catch (error) {
      phoneNotice.set(`Worktrees failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function createPhoneWorktree(): Promise<void> {
    const branch = normalizeWorktreeBranch(phoneWorktreeBranch());
    if (!branch) {
      phoneNotice.set("Give the worktree a branch name first.");
      return;
    }
    const active = phone();
    const open = phoneSelected();
    if (!active || !open) return;
    const cwd = phoneGitCwd() || modelThreadCwd(open.id);
    busy.set(true);
    try {
      const value = await active.request("git/createManagedWorktree", {
        cwd,
        branch,
      } as unknown as JsonValue);
      phoneNotice.set(worktreeCreatedNotice(value));
      phoneWorktreeBranch.set("");
      await refreshPhoneWorktrees();
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Removal is only offered for a clean checkout; the Mac refuses the rest too. */
  async function removePhoneWorktree(row: WorktreeRow): Promise<void> {
    const active = phone();
    const open = phoneSelected();
    if (!active || !open || !canRemoveWorktree(row)) return;
    const cwd = phoneGitCwd() || modelThreadCwd(open.id);
    busy.set(true);
    try {
      const value = await active.request("git/removeWorktreeSafely", {
        cwd,
        worktreePath: row.path,
      } as unknown as JsonValue);
      phoneNotice.set(worktreeRemovedNotice(value));
      await refreshPhoneWorktrees();
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Runs one toolbar action and streams its phase list while it works. */
  async function runPhoneGitAction(kind: TurnGitActionKind): Promise<void> {
    const active = requirePhoneLink("Git actions");
    const open = phoneSelected();
    if (!active || !open) {
      if (!open) pushPhoneToolLine("Open a task first — Git actions run in its folder.");
      return;
    }
    const cwd = phoneGitCwd() || modelThreadCwd(open.id);
    phoneGitBusy.set(true);
    phoneGitProgress.set([]);
    try {
      const result = await active.runGitAction(cwd, kind, {
        message: phoneCommitMessage().trim() || undefined,
        onProgress: (progress) => {
          phoneGitProgress.set(gitPhaseLines(progress).map((line) => `${line.status === "active" ? "▶" : line.status === "completed" ? "✓" : line.status === "skipped" ? "–" : "·"} ${line.title}`));
        },
      });
      pushPhoneToolLine(gitActionResultSummary(kind, result));
      phoneNotice.set(gitActionResultSummary(kind, result));
      await refreshPhoneThreads(true);
      await refreshPhoneGit();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pushPhoneToolLine(`${gitAction(kind).title} failed: ${message}`);
      phoneNotice.set(`${gitAction(kind).title} failed: ${message}`);
    } finally {
      phoneGitBusy.set(false);
      phoneGitProgress.set([]);
    }
  }

  /** Loads a clip from Files and measures it here, the way the Swift preflight does. */
  async function loadVoiceClip(): Promise<void> {
    try {
      const [picked] = await Picker.pickFiles({
        filters: [{ name: "Audio", extensions: ["wav", "m4a", "mp4"] }],
        maxSize: VOICE_MAX_BYTES,
      });
      if (!picked) return;
      if (!picked.file) {
        phoneVoicePhase.set("failed");
        phoneVoiceResult.set("That clip is larger than 10 MB.");
        return;
      }
      const bytes = new Uint8Array(await picked.file.arrayBuffer());
      // A data: URL prefix is legal base64, so strip anything that is not one.
      const prepared = prepareVoiceClip({ name: picked.name, mimeType: picked.type, bytes });
      if (!prepared.ok) {
        phoneVoicePhase.set("failed");
        phoneVoiceResult.set(prepared.message);
        return;
      }
      phoneVoiceClip.set({ clip: prepared.clip, audioBase64: toBase64(bytes) });
      phoneVoicePhase.set("ready");
      phoneVoiceResult.set(voiceClipLabel(prepared.clip));
    } catch (error) {
      phoneVoicePhase.set("failed");
      phoneVoiceResult.set(`That clip could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function transcribeOnPhone(): Promise<void> {
    const loaded = phoneVoiceClip();
    if (!loaded) {
      phoneVoicePhase.set("failed");
      phoneVoiceResult.set(voiceButtonState("idle", true).label);
      return;
    }
    const active = phone();
    if (!active) return;
    phoneVoicePhase.set("transcribing");
    try {
      const text = await active.transcribeVoice(loaded.audioBase64, loaded.clip);
      phoneVoicePhase.set("done");
      phoneVoiceResult.set(text);
      phoneVoiceClip.set(null);
      pushPhoneToolLine(`Transcribed ${text.length} characters.`);
    } catch (error) {
      phoneVoicePhase.set("failed");
      phoneVoiceResult.set(error instanceof Error ? error.message : String(error));
    }
  }

  function clearVoiceClip(): void {
    phoneVoiceClip.set(null);
    phoneVoicePhase.set("idle");
    phoneVoiceResult.set("");
  }

  /** The companion remembers where it was parked, like the desktop app does. */
  async function restorePetPosition(): Promise<void> {
    try {
      const stored = await Storage.getItem("remodex.petPosition");
      if (!stored) return;
      const parsed = JSON.parse(stored) as { normalizedX?: unknown; normalizedY?: unknown };
      if (typeof parsed.normalizedX === "number" && typeof parsed.normalizedY === "number") {
        petPosition.set({ normalizedX: parsed.normalizedX, normalizedY: parsed.normalizedY });
      }
    } catch {
      // A corrupt entry just means the pet starts at its default spot.
    }
  }

  function movePetTo(position: { normalizedX: number; normalizedY: number }): void {
    petPosition.set(position);
    void Storage.setItem("remodex.petPosition", JSON.stringify(position)).catch(() => undefined);
  }

  /** `pet/list` stays metadata-only; only the pet on stage pulls its sheet. */
  async function loadPets(): Promise<void> {
    const active = phone();
    if (!active) return;
    try {
      phonePets.set(await active.pets(false));
      const first = phonePets()[0];
      if (!phonePetId() && first) phonePetId.set(first.id);
    } catch (error) {
      pushPhoneToolLine(`Pets unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function showPet(id: string): Promise<void> {
    const active = phone();
    if (!active) return;
    phonePetId.set(id);
    const loaded = phonePets().find((pet) => pet.id === id);
    if (loaded?.spritesheetDataUrl) return;
    try {
      const [hydrated] = await active.pets(true);
      if (hydrated) {
        phonePets.set(phonePets().map((pet) => (pet.id === hydrated.id ? hydrated : pet)));
      }
    } catch (error) {
      pushPhoneToolLine(`That pet could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function activePet(): PetCatalogEntry | null {
    return phonePets().find((pet) => pet.id === phonePetId()) ?? null;
  }

  /** The pet the companion floats: the chosen one, else the first with a sheet. */
  function petStageEntry(): PetCatalogEntry | null {
    const chosen = activePet();
    if (chosen?.spritesheetDataUrl) return chosen;
    return phonePets().find((pet) => pet.spritesheetDataUrl) ?? null;
  }

  /** The pet reacts to whatever the open task is doing, as the Mac reports it. */
  function petStatus() {
    const open = phoneSelected();
    const entry = open ? phone()?.activity(open.id) : null;
    return petStatusFromActivity(
      entry
        ? [
            {
              runtime: entry.runtime,
              approvalRequired: entry.approvalRequired,
              userInputRequired: entry.userInputRequired,
              lastOutcome: entry.lastOutcome ?? "",
            },
          ]
        : []
    );
  }

  async function loadOpencodeModels(): Promise<void> {
    const active = phone();
    if (!active) return;
    try {
      const models = await active.opencodeModels();
      phoneOpencodeModels.set(models);
      if (!phoneOpencodeModelId() && models[0]) phoneOpencodeModelId.set(models[0].id);
    } catch (error) {
      pushPhoneToolLine(`OpenCode models unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function startOpencodeTask(): Promise<void> {
    const active = phone();
    if (!active) return;
    const cwd = phoneOpencodeCwd().trim();
    if (!cwd) {
      pushPhoneToolLine("Type the checkout path for the new OpenCode task.");
      return;
    }
    const modelId = phoneOpencodeModelId().trim();
    if (!modelId) {
      pushPhoneToolLine("Pick an OpenCode model first.");
      return;
    }
    try {
      const threadId = await active.startOpencodeThread({
        cwd,
        modelId,
        variant: phoneOpencodeVariant().trim() || undefined,
      });
      if (!threadId) {
        pushPhoneToolLine("The Mac did not return a task id.");
        return;
      }
      pushPhoneToolLine(`Started ${threadId} on ${modelId}.`);
      await refreshPhoneThreads();
    } catch (error) {
      pushPhoneToolLine(`OpenCode task failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function loadPiModels(): Promise<void> {
    const active = phone();
    if (!active) return;
    try {
      const models = await active.piModels();
      phonePiModels.set(models);
      if (!phonePiModelId() && models[0]) phonePiModelId.set(models[0].id);
    } catch (error) {
      pushPhoneToolLine(`Pi models unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  async function startPiTask(): Promise<void> {
    const active = phone();
    if (!active) return;
    const cwd = phonePiCwd().trim();
    if (!cwd) {
      pushPhoneToolLine("Type the checkout path for the new Pi task.");
      return;
    }
    const modelId = phonePiModelId().trim();
    if (!modelId) {
      pushPhoneToolLine("Pick a Pi model first.");
      return;
    }
    try {
      const threadId = await active.startPiThread({
        cwd,
        modelId,
        effort: phonePiEffort().trim() || undefined,
      });
      if (!threadId) {
        pushPhoneToolLine("The Mac did not return a task id.");
        return;
      }
      pushPhoneToolLine(`Started ${threadId} on ${modelId}.`);
      await refreshPhoneThreads();
    } catch (error) {
      pushPhoneToolLine(`Pi task failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  async function registerPhonePushToken(): Promise<void> {    const token = phonePushToken().trim();
    if (!token) {
      pushPhoneToolLine("Paste the APNs device token first.");
      return;
    }
    await runPhoneMethod("notifications/push/register", {
      deviceToken: token,
      alertsEnabled: phoneAlertsEnabled(),
      appEnvironment: phonePushEnv(),
    });
  }

  /**
   * Scans the Mac's pairing code and fills the field; pairing stays the next
   * press, so a mis-scan cannot replace a Mac this phone already trusts.
   */
  async function scanPairingCode(): Promise<void> {
    const active = phone();
    if (!active) return;
    busy.set(true);
    phoneNotice.set(null);
    try {
      const read = await active.scanPairingCode();
      if (read.kind === "payload") {
        phonePaste.set(read.text);
        phoneNotice.set(`Read a pairing code for ${read.payload.displayName || "this Mac"}. Press Pair to connect.`);
      } else if (read.kind === "shortCode") {
        phoneNotice.set("That is the short pairing code. Type it into the pairing screen on this phone.");
      } else {
        phoneNotice.set(read.message);
      }
      refreshPhone();
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Reads a code out of a screenshot, for when the camera is refused or unusable. */
  async function readPairingImage(): Promise<void> {
    const active = phone();
    if (!active) return;
    busy.set(true);
    phoneNotice.set(null);
    try {
      const [picked] = await Picker.pickImages({ multiple: false, maxDimension: 2_400 });
      if (!picked) return;
      const bytes = new Uint8Array(await picked.file.arrayBuffer());
      const read = await active.readPairingImage(bytes);
      if (read.kind === "payload") {
        phonePaste.set(read.text);
        phoneNotice.set(`Read a pairing code for ${read.payload.displayName || "this Mac"}. Press Pair to connect.`);
      } else if (read.kind === "shortCode") {
        phoneNotice.set("That is the short pairing code. Type it into the pairing screen on this phone.");
      } else {
        phoneNotice.set(read.message);
      }
      refreshPhone();
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function pairWithMac(): Promise<void> {
    const active = phone();
    if (!active) return;
    busy.set(true);
    phoneNotice.set(null);
    try {
      const result = await active.connect(phonePaste());
      phoneNotice.set(result.message);
      refreshPhone();
      await refreshPhoneThreads();
      await refreshPhoneAccount();
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  function disconnectPhone(): void {
    const active = phone();
    if (!active) return;
    active.disconnect();
    refreshPhone();
    phoneThreads.set([]);
    phoneSelected.set(null);
    phoneNotice.set("Disconnected from the Mac.");
  }

  /** Mirrors the controller's stored options into the composer's controls. */
  function syncPhoneTurnSignals(threadId: string): void {
    const active = phone();
    if (!active) return;
    const options = active.turnOptions(threadId);
    phoneFastMode.set(options.serviceTier === "fast");
    phonePlanMode.set(options.collaborationMode === "plan");
    if (options.model) phoneModel.set(options.model);
    phoneEffort.set(options.effort);
    phoneAccess.set(active.accessMode(threadId));
  }

  async function openPhoneThread(thread: { id: string; title?: string | null }): Promise<void> {
    const active = phone();
    if (!active) return;
    // A banner about the task being opened is already answered by opening it.
    phoneBanner.set(null);
    // Opening the task that finished clears its alert and its share of the badge.
    if (unreadFinishes > 0) {
      unreadFinishes = 0;
      void Notifications.close(alertToClose(thread.id)).catch(() => undefined);
      void Notifications.setBadge(0).catch(() => undefined);
    }
    busy.set(true);
    try {
      const model = await active.threadModel(thread.id);
      syncPhoneTurnSignals(thread.id);
      // The catalog decides which models, efforts and Fast tiers are on offer.
      await loadPhoneModels(thread.id);
      // Skills and plugins are scoped to the task's own checkout.
      await loadPhoneMentions(modelThreadCwd(thread.id));
      const cachedUsage = active.contextUsage(thread.id);
      phoneContext.set(cachedUsage);
      if (!cachedUsage) {
        void active.refreshContextUsage(thread.id).then((usage) => {
          // A late answer for another task must not paint this one.
          if (usage && phoneSelected()?.id === thread.id) phoneContext.set(usage);
        });
      }
      phoneSelected.set({
        id: thread.id,
        title: thread.title?.trim() || thread.id,
        rows: phoneMessageRows(model.messages()),
        plan: phonePlanRows(model),
        status: phoneStatusLine(model),
        settings: phoneSettingLabels(model),
        cwd: ((thread as { cwd?: string | null }).cwd ?? null),
        changes: sessionDiffLabel(sessionDiffTotals(model.messages(), "unpushed")),
        revertTurnId: lastTurnId(),
        revertDiff: diffForTurn(
          model.diffs().map((entry) => ({ turnId: entry.turnId, diff: entry.diff })),
          lastTurnId()
        ),
      });
      phoneHasOlder.set(active.hasOlderTurns(thread.id));
      // Goals persist on the Mac, so the chip asks instead of guessing.
      await refreshPhoneGoal(thread.id);
      // Worktrees belong to the project, so they are read after the task is open.
      phoneWorktrees.set([]);
      await refreshPhoneWorktrees();
      await loadPhoneBranches(((thread as { cwd?: string | null }).cwd ?? null));
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Branches belong to the checkout, so they are read after the task is open. */
  async function loadPhoneBranches(cwd: string | null): Promise<void> {
    const active = phone();
    if (!active || !cwd) {
      phoneBranchPicker.set(null);
      return;
    }
    try {
      phoneBranchPicker.set(branchPickerFrom(await active.request("git/branches", { cwd })));
    } catch {
      // A checkout without git is not an error the reader has to see.
      phoneBranchPicker.set(null);
    }
  }

  /** Switches the open task's checkout to another branch and reloads what it shows. */
  async function switchPhoneBranch(branch: string): Promise<void> {
    const active = phone();
    const selected = phoneSelected();
    if (!active || !selected) return;
    busy.set(true);
    try {
      const params = branchSwitchParams(selected.cwd, branch);
      await active.request("git/checkout", params);
      phoneNotice.set(`Switched to ${params.branch}.`);
      await loadPhoneBranches(selected.cwd);
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Creates a branch in the open checkout and switches to it. */
  async function createPhoneBranch(): Promise<void> {
    const active = phone();
    const selected = phoneSelected();
    if (!active || !selected) return;
    busy.set(true);
    try {
      const params = branchCreateParams(selected.cwd, phoneNewBranch());
      await active.request("git/createBranch", params);
      await active.request("git/checkout", {
        cwd: params.cwd,
        branch: params.branch,
      });
      phoneNotice.set(`Created and switched to ${params.branch}.`);
      phoneNewBranch.set("");
      await loadPhoneBranches(selected.cwd);
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** One older page of turns, merged ahead of what is already on screen. */
  async function loadOlderPhoneTurns(): Promise<void> {
    const active = phone();
    const selected = phoneSelected();
    if (!active || !selected) return;
    busy.set(true);
    try {
      const added = await active.loadOlderTurns(selected.id);
      const model = active.openThreadModel(selected.id);
      if (model) {
        phoneSelected.set({
          ...selected,
          rows: phoneMessageRows(model.messages()),
          plan: phonePlanRows(model),
          status: phoneStatusLine(model),
          changes: sessionDiffLabel(sessionDiffTotals(model.messages(), "unpushed")),
        });
      }
      phoneHasOlder.set(active.hasOlderTurns(selected.id));
      phoneNotice.set(added > 0 ? "Loaded older turns." : "No older turns left on the Mac.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Copies a row's body, which is the fastest way to reuse an answer on a phone. */
  async function copyPhoneRow(row: { text: string }): Promise<void> {
    try {
      await Clipboard.writeText(row.text);
      phoneNotice.set("Copied.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    }
  }

  /** Opens the file a review finding names, so the line is one tap away. */
  async function openPhoneFinding(finding: CodeCommentFinding): Promise<void> {
    await openPhoneFile(finding.file);
  }

  /** Hands a proposed plan back to Codex as the next prompt. */
  async function usePhonePlan(plan: ProposedPlan | null): Promise<void> {
    if (!plan) return;
    phonePrompt.set(planApprovalPrompt(plan));
    phoneNotice.set("Plan moved into the composer — edit it if you want, then send.");
  }

  async function copyPhonePlan(plan: ProposedPlan | null): Promise<void> {
    if (!plan) return;
    try {
      await Clipboard.writeText(plan.body);
      phoneNotice.set("Plan copied.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Runs whatever the chosen command stands for. Actions go to the runtime; a
   * prompt lands in the composer for the user to finish; a notice says where the
   * surface already lives, which is better than a silent no-op.
   */
  async function chooseSlashCommand(command: SlashCommand): Promise<void> {
    selectionHaptic();
    phonePrompt.set(draftAfterCommand(phonePrompt(), command));
    const hint = slashCommandHint(command);
    if (hint) {
      phoneNotice.set(hint);
      return;
    }
    const active = phone();
    if (!active || command.kind !== "action" || !command.method) return;
    const threadId = phoneSelected()?.id;
    if (!threadId) {
      phoneNotice.set("Open a task before running that command.");
      return;
    }
    busy.set(true);
    try {
      if (command.method === "phone/feedback") {
        await copyFeedbackEmail();
        return;
      }
      if (command.method === "review/start") {
        await startPhoneReview({ type: "uncommittedChanges" });
        return;
      }
      if (command.method === "thread/compact/start") {
        await active.compactThread(threadId);
        phoneNotice.set("Compacting older context…");
      } else if (command.method === "thread/fork") {
        await active.request("thread/fork", { threadId });
        await refreshPhoneThreads();
        phoneNotice.set("Forked into a new task.");
      } else {
        const reply = await active.request(command.method, { threadId });
        phoneNotice.set(contextStatusLine(reply));
      }
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function sendPhonePrompt(): Promise<void> {
    const active = phone();
    const selected = phoneSelected();
    if (!active || !selected) return;
    const text = phonePrompt()
      .trim();
    if (!text) {
      phoneNotice.set("Type what Codex should do first.");
      return;
    }
    impactHaptic("light");
    rememberPhoneTurnOptions(selected.id);
    busy.set(true);
    try {
      const turnId = await active.sendPromptWithImages(
        selected.id,
        text,
        [],
        phoneMentionSelection(text)
      );
      if (turnId) {
        lastTurnId.set(turnId);
        phoneNotice.set("Sent to Codex.");
      } else {
        phoneNotice.set("Queued until the running turn finishes.");
        refreshPhoneFeed();
      }
      phonePrompt.set("");
      await openPhoneThread({ id: selected.id, title: selected.title } as ThreadSummary);
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Pulls a queued follow-up back into the composer so it can be rewritten. */
  function editQueuedPrompt(index: number): void {
    const active = phone();
    const thread = phoneSelected();
    if (!active || !thread) return;
    const text = active.takeQueuedPrompt(thread.id, index);
    if (text === null) return;
    selectionHaptic();
    phonePrompt.set(text);
    refreshPhoneFeed();
  }

  /** Sends a queued follow-up into the running turn instead of waiting for it. */
  async function steerQueuedPrompt(index: number): Promise<void> {
    const active = phone();
    const thread = phoneSelected();
    if (!active || !thread) return;
    const text = active.takeQueuedPrompt(thread.id, index);
    if (text === null) return;
    const running = lastTurnId();
    if (!running) {
      phonePrompt.set(text);
      refreshPhoneFeed();
      phoneNotice.set("That task is not running — the message is back in the composer.");
      return;
    }
    busy.set(true);
    try {
      await active.steerTurn(thread.id, text, running);
      phoneNotice.set("Steered the running turn.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
      refreshPhoneFeed();
    }
  }

  function deleteQueuedPrompt(index: number): void {
    const active = phone();
    const thread = phoneSelected();
    if (!active || !thread) return;
    active.dropQueuedPrompt(thread.id, index);
    selectionHaptic();
    refreshPhoneFeed();
  }

  async function steerPhonePrompt(): Promise<void> {
    const active = phone();
    const selected = phoneSelected();
    if (!active || !selected) return;
    const text = phoneSteer().trim();
    if (!text) {
      phoneNotice.set("Type a steering message first.");
      return;
    }
    busy.set(true);
    try {
      await active.steerTurn(selected.id, text, lastTurnId() ?? undefined);
      phoneSteer.set("");
      phoneNotice.set("Steering message sent.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }



  /** The Codex app on the Mac takes the thread over; the phone keeps mirroring it. */
  /** Reads the persisted goal for the open task; a runtime without goals has none. */
  async function refreshPhoneGoal(threadId?: string): Promise<void> {
    const active = phone();
    const target = threadId ?? phoneSelected()?.id ?? "";
    if (!active || !target) {
      phoneGoal.set(null);
      return;
    }
    try {
      const goal = await active.threadGoal(target);
      phoneGoal.set(goal);
      phoneGoalObjective.set(goal?.objective ?? "");
      phoneGoalBudget.set(goal && goal.tokenBudget !== null ? `${goal.tokenBudget}` : "");
    } catch (error) {
      phoneNotice.set(`Goal read failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * The goal sheet writes through `thread/goal/set`: pausing and resuming change
   * only the status, editing rewrites the objective, and an empty budget field
   * removes the limit — the tri-state the wire protocol needs.
   */
  async function changePhoneGoal(mode: "start" | "edit" | "pause" | "resume" | "budget" | "clear"): Promise<void> {
    const active = phone();
    const open = phoneSelected();
    if (!active || !open) {
      pushPhoneToolLine("Open a task first — goals belong to a task.");
      return;
    }
    phoneGoalBusy.set(true);
    try {
      if (mode === "clear") {
        const cleared = await active.clearThreadGoal(open.id);
        phoneGoal.set(null);
        phoneGoalObjective.set("");
        phoneGoalBudget.set("");
        phoneNotice.set(cleared ? "Goal cleared." : "That task had no goal to clear.");
        return;
      }
      if (mode === "pause" || mode === "resume") {
        const goal = await active.setThreadGoal(open.id, {
          status: mode === "pause" ? "paused" : "active",
        });
        phoneGoal.set(goal);
        phoneNotice.set(`Goal ${goalStatusLabel(goal.status).toLowerCase()}.`);
        return;
      }
      if (mode === "start" || mode === "edit") {
        const objective = phoneGoalObjective().trim();
        if (!objective) {
          phoneNotice.set("A goal needs an objective.");
          return;
        }
        const budget = parseGoalBudget(phoneGoalBudget());
        if ("error" in budget) {
          phoneNotice.set(budget.error);
          return;
        }
        const goal = await active.setThreadGoal(open.id, {
          objective,
          status: "active",
          tokenBudget: budget.budget,
        });
        phoneGoal.set(goal);
        phoneGoalBudget.set(goal.tokenBudget === null ? "" : `${goal.tokenBudget}`);
        phoneNotice.set(`Goal ${goalStatusLabel(goal.status).toLowerCase()} · ${goalUsageSummary(goal)}`);
        return;
      }
      const budget = parseGoalBudget(phoneGoalBudget());
      if ("error" in budget) {
        phoneNotice.set(budget.error);
        return;
      }
      const goal = await active.setThreadGoal(open.id, { tokenBudget: budget.budget });
      phoneGoal.set(goal);
      phoneGoalBudget.set(goal.tokenBudget === null ? "" : `${goal.tokenBudget}`);
      phoneNotice.set(budget.budget === null ? "Token budget removed." : "Token budget set.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      phoneGoalBusy.set(false);
    }
  }


  async function continueOnDesktop(): Promise<void> {
    const active = phone();
    const thread = phoneSelected();
    if (!active || !thread) return;
    try {
      await active.request("desktop/continueOnDesktop", { threadId: thread.id });
      phoneNotice.set("Handed this task to the Codex app on your Mac.");
    } catch (error) {
      phoneNotice.set(`Handoff failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Mirrors the composer toggles into the controller that builds `turn/start`. */
  function rememberPhoneTurnOptions(threadId: string): void {
    const active = phone();
    if (!active) return;
    // An empty model keeps whatever the task already had instead of clearing it.
    const model = phoneModel().trim();
    const effort = phoneEffort().trim();
    const current = active.turnOptions(threadId);
    const options = active.setTurnOptions(threadId, {
      serviceTier: phoneFastMode() ? "fast" : "default",
      collaborationMode: phonePlanMode() ? "plan" : "default",
      model: model || current.model,
      effort: effort || current.effort,
    });
    if (options.collaborationMode === "plan" && !options.model) {
      phoneNotice.set("Plan mode needs a model — pick one for this task first.");
    }
  }

  /** Whether the current model can take the priority tier at all. */
  function fastModeAllowed(threadId: string): boolean {
    const models = phoneModels();
    if (!models.length) return true;
    const active = phone();
    const model = (phoneModel() || active?.turnOptions(threadId).model || "").trim();
    return model ? fastModeAvailable(models, model) : true;
  }

  /**
   * Picking a model narrows what the composer can offer: a model without Fast
   * clears the tier, and an effort it does not accept falls back to its default.
   */
  function selectPhoneModel(threadId: string, modelId: string): void {
    const models = phoneModels();
    phoneModel.set(modelId);
    if (models.length) {
      if (!fastModeAvailable(models, modelId)) phoneFastMode.set(false);
      phoneEffort.set(reconcileEffort(models, modelId, phoneEffort()));
    }
    rememberPhoneTurnOptions(threadId);
  }

  /** Loads the Mac's model catalog once per task and reconciles the composer. */
  /**
   * The composer's `@` catalog: skills and mentionable plugins for the task's
   * own cwd, refreshed on demand like the original's mention sheet.
   */
  /** The task's own cwd, when the Mac reported one. */
  function modelThreadCwd(threadId: string): string {
    const row = phoneThreads().find((entry) => entry.id === threadId);
    return row?.cwd ?? "";
  }

  async function loadPhoneMentions(cwd?: string): Promise<void> {
    const active = phone();
    if (!active) return;
    const cwds = cwd ? [cwd] : [];
    try {
      const [skills, plugins] = await Promise.all([active.skills(cwds), active.plugins(cwds)]);
      phoneSkills.set(skills);
      phonePlugins.set(plugins);
    } catch (error) {
      phoneNotice.set(`Mentions unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** A one-line readout of what the prompt's `@tokens` will resolve to. */
  function phoneMentionSummary(): string {
    const selection = phoneMentionSelection(phonePrompt());
    const parts = [
      ...selection.skills.map((skill) => skill.name),
      ...selection.plugins.map((plugin) => plugin.displayTitle),
    ];
    if (parts.length) return `Attached: ${parts.join(", ")}`;
    const skills = phoneSkills();
    const plugins = phonePlugins();
    if (!skills.length && !plugins.length) return "No skills or plugins reported by the Mac yet.";
    return `${skills.length} skills, ${plugins.length} plugins available — type @ to attach one.`;
  }

  /** The `@` affordances offered under the composer. */
  function phoneMentionChoices(): Array<{ label: string; token: string }> {
    const query = phoneMentionQuery().trim().toLowerCase();
    const skills = phoneSkills()
      .filter((skill) => !query || skill.id.includes(query))
      .slice(0, 4)
      .map((skill) => ({ label: skillLabel(skill), token: `@${skill.name} ` }));
    const plugins = phonePlugins()
      .filter((plugin) => pluginMatchesQuery(plugin, query))
      .slice(0, 3)
      .map((plugin) => ({ label: plugin.displayTitle, token: `@${plugin.name} ` }));
    return [...skills, ...plugins];
  }

  /** Appends a mention token to the prompt and keeps focus on the composer. */
  function insertPhoneMention(token: string): void {
    const current = phonePrompt().trimEnd();
    phonePrompt.set(current ? `${current} ${token}` : token);
    phoneMentionQuery.set("");
    phoneFileMatches.set([]);
  }

  /**
   * The `@` file panel. The Mac does the walking (`fuzzyFileSearch` scoped to the
   * task's checkout) so the phone never touches the disk; an empty query asks
   * nothing, which keeps the panel shut until there is something to match.
   */
  async function searchPhoneFiles(draft: string): Promise<void> {
    const query = fileQueryFor(draft);
    const active = phone();
    if (!active || !query) {
      phoneFileMatches.set([]);
      return;
    }
    const root = modelThreadCwd(phoneSelected()?.id ?? "");
    if (!root) {
      phoneFileMatches.set([]);
      return;
    }
    try {
      phoneFileMatches.set(await active.fileMatches([root], query));
    } catch (error) {
      phoneFileMatches.set([]);
      phoneNotice.set(
        `File search unavailable: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /** Replaces the trailing `@token` with the chosen path. */
  function attachPhoneFile(match: PhoneFileMatch): void {
    phonePrompt.set(insertFileMention(phonePrompt(), match.path));
    phoneFileMatches.set([]);
    phoneMentionQuery.set("");
  }

  /** `@token` resolution for the prompt about to be sent. */
  function phoneMentionSelection(text: string): PhoneMentionSelection {
    return resolveMentionTokens(text, phoneSkills(), phonePlugins());
  }

  async function loadPhoneModels(threadId: string): Promise<void> {
    const active = phone();
    if (!active) return;
    try {
      const models = await active.modelOptions();
      phoneModels.set(models);
      if (!models.length) return;
      const remembered = active.turnOptions(threadId);
      const chosen = pickModelSelection(models, remembered.model);
      if (chosen && chosen !== remembered.model) phoneModel.set(chosen);
      if (!fastModeAvailable(models, chosen)) phoneFastMode.set(false);
      phoneEffort.set(reconcileEffort(models, chosen, remembered.effort));
      rememberPhoneTurnOptions(threadId);
      // Plan mode is advertised by the runtime; disable the toggle when it is not,
      // but never silently turn a plan the Mac stored back off.
      const planSupport = await active.planModeSupported();
      phonePlanAvailable.set(planSupport || active.turnOptions(threadId).collaborationMode === "plan");
    } catch (error) {
      // The built-in list keeps the composer usable on a bridge without model/list.
      phoneNotice.set(`Model list unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function togglePhoneFastMode(threadId: string): void {
    phoneFastMode.set(!phoneFastMode());
    rememberPhoneTurnOptions(threadId);
    phoneNotice.set(phoneFastMode() ? "Fast mode on: this task asks Codex for priority." : "Fast mode off.");
  }

  async function selectPhoneAccess(threadId: string, mode: PhoneAccessMode): Promise<void> {
    const active = phone();
    if (!active) return;
    const previous = phoneAccess();
    phoneAccess.set(mode);
    busy.set(true);
    try {
      const stored = await active.setAccessMode(threadId, mode);
      phoneAccess.set(stored);
      phoneNotice.set(`Access: ${accessModeLabel(stored)}.`);
    } catch (error) {
      // The Mac refused every spelling, so the picker goes back to what it knows.
      phoneAccess.set(previous);
      phoneNotice.set(
        mode === "auto-review"
          ? "Approve for me needs a newer Codex on the Mac. Update Codex and retry."
          : error instanceof Error
            ? error.message
            : String(error),
      );
    } finally {
      busy.set(false);
    }
  }

  async function probePlanMode(active: NonNullable<ReturnType<typeof phone>>): Promise<void> {
    phonePlanSupported.set(await active.planModeSupported());
  }

  function togglePhonePlanMode(threadId: string): void {
    if (!phonePlanSupported()) {
      phoneNotice.set("This runtime does not advertise plan mode.");
      return;
    }
    phonePlanMode.set(!phonePlanMode());
    rememberPhoneTurnOptions(threadId);
    const active = phone();
    const ready = active ? active.turnOptions(threadId).model !== "" : false;
    if (phonePlanMode() && !ready) {
      phoneNotice.set("Plan mode needs a model — pick one for this task first.");
      return;
    }
    phoneNotice.set(phonePlanMode() ? "Plan mode on: the next turn plans before it acts." : "Plan mode off.");
  }

  async function archivePhoneThread(thread: { id: string; title: string }, archived: boolean): Promise<void> {
    const active = phone();
    if (!active) return;
    busy.set(true);
    try {
      await active.archiveThread(thread.id, archived);
      // The Mac owns the archive state, so the list is re-read instead of patched.
      await refreshPhoneThreads(true);
      if (phoneSelected()?.id === thread.id) phoneSelected.set(null);
      phoneNotice.set(
        archived
          ? `Archived ${thread.title}. Restore it from the Mac's archived list.`
          : `Restored ${thread.title}.`
      );
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function renamePhoneThread(thread: { id: string; title: string }): Promise<void> {
    const active = phone();
    const name = phoneRename().trim();
    if (!active) return;
    if (!name) {
      phoneNotice.set("Type the new task name first.");
      return;
    }
    busy.set(true);
    try {
      const stored = await active.renameThread(thread.id, name);
      const selected = phoneSelected();
      if (selected?.id === thread.id) phoneSelected.set({ ...selected, title: stored });
      phoneRename.set("");
      phoneRowRename.set("");
      await refreshPhoneThreads(true);
      phoneNotice.set(`Renamed to ${stored}.`);
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /**
   * A local fork stays in the same project; a worktree fork creates the branch
   * first and then moves the copy into it, which is the two-step the original uses.
   */
  async function forkPhoneThread(
    thread: { id: string; title: string; cwd?: string | null },
    destination: ForkDestination = "local"
  ): Promise<void> {
    const active = phone();
    if (!active) return;
    busy.set(true);
    try {
      let targetCwd: string | null = null;
      if (destination === "newWorktree") {
        const branch = phoneForkBranch().trim() || forkBranchName(thread);
        const params = forkWorktreeParams(thread.cwd ?? "", branch);
        const created = (await active.request(
          "git/createWorktree",
          params as unknown as JsonValue
        )) as unknown as { branch?: string; worktreePath?: string; alreadyExisted?: boolean };
        if (created?.alreadyExisted) {
          phoneNotice.set(
            `A worktree for ${created.branch ?? branch} already exists. Choose a different name.`
          );
          busy.set(false);
          phoneForkBranch.set("");
          return;
        }
        targetCwd = forkProjectPath(created?.worktreePath);
      }
      const forked = await active.forkThread(thread.id, { cwd: targetCwd });
      await refreshPhoneThreads(true);
      phoneNotice.set(
        forked.threadId
          ? destination === "newWorktree"
            ? `Forked into a new worktree: ${forked.title ?? forked.threadId}.`
            : `Forked into ${forked.title ?? forked.threadId}.`
          : "The Mac did not report the forked task."
      );
      phoneForkBranch.set("");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /**
   * The original hands a prefilled `mailto:` to the mail app. nsh has no API to hand
   * a URL to another app on iOS, so the same report is copied instead.
   */
  /** Copies the developer's address, prefilled with an error when there is one. */
  async function copyFeedbackEmail(errorMessage?: string): Promise<void> {
    const current = snapshot();
    const selected = phoneSelected();
    const report = (errorMessage ?? "").trim();
    const url = feedbackMailtoUrl({
      errorMessage: report || current.lastError || phoneNotice(),
      threadId: selected?.id ?? null,
      connected: current.connectionStatus === "connected",
      appLabel: `Remodex ${APP_VERSION} (${hostIsMobile ? "iPhone" : "Mac"})`,
      cliVersion: (current as { bridgeVersion?: string | null }).bridgeVersion ?? null,
      now: Date.now(),
    });
    try {
      await Clipboard.writeText(url);
      phoneNotice.set(
        report || current.lastError || phoneNotice()
          ? "Copied a feedback email with the last error. Paste it into a message to the developer."
          : "Copied the developer's address. Describe what went wrong before sending it."
      );
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Starts the reviewer in this task. The runtime's own row is the prompt, so the
   * notice quotes it back instead of inventing a summary of a review that has
   * only just been queued.
   */
  async function startPhoneReview(target: CodexReviewTarget): Promise<void> {
    const active = phone();
    const threadId = phoneSelected()?.id;
    if (!active || !threadId) return;
    busy.set(true);
    try {
      const text = await active.startReview(threadId, target);
      phoneNotice.set(`Started a review: ${text}.`);
      await refreshPhoneFeed();
      const model = await active.threadModel(threadId);
      const open = phoneSelected();
      if (open && open.id === threadId) {
        phoneSelected.set({
          ...open,
          rows: phoneMessageRows(model.messages()),
          plan: phonePlanRows(model),
          status: phoneStatusLine(model),
          changes: sessionDiffLabel(sessionDiffTotals(model.messages(), "unpushed")),
        });
      }
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function compactPhoneThread(thread: { id: string; title: string }): Promise<void> {
    const active = phone();
    if (!active) return;
    busy.set(true);
    try {
      await active.compactThread(thread.id);
      phoneNotice.set(`Compacting ${thread.title}.`);
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Opens a path the turn touched, reusing the memo so an unchanged file is cheap. */
  async function openPhoneFile(path: string): Promise<void> {
    const active = phone();
    const selected = phoneSelected();
    if (!active || !selected) return;
    const cwd = modelThreadCwd(selected.id);
    const kind = previewKind(path);
    if (kind === "none") {
      phoneNotice.set(previewFallbackNotice(path));
      return;
    }
    busy.set(true);
    try {
      if (kind === "image") {
        const memo = phoneImageMemos.get(`${selected.id}:${path}`);
        const image = await active.readWorkspaceImage(path, cwd, memo);
        if (!image) {
          phoneNotice.set("The Mac did not send this image.");
          return;
        }
        phoneImageMemos.set(`${selected.id}:${path}`, imagePreviewMemo(image));
        phoneFile.set(null);
        phoneImageView.set({
          path: image.path,
          caption: imagePreviewCaption(image),
          dataUrl: image.dataUrl,
        });
        return;
      }
      const memo = phoneFileMemos.get(`${selected.id}:${path}`);
      const preview = await active.readWorkspaceFile(path, cwd, memo);
      if (!preview) {
        phoneNotice.set("The Mac did not send this file's contents.");
        return;
      }
      phoneFileMemos.set(`${selected.id}:${path}`, previewMemo(preview));
      phoneImageView.set(null);
      const body = previewBody(preview);
      phoneFile.set({
        path: preview.path,
        header: previewHeader(preview),
        text: body.text,
        footer: previewFooter(body),
      });
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  /** Asks the bridge whether the task's last diff can be undone, then does it. */
  /** The one-shot retry approval the Mac offered for a denied review. */
  /** The reasoning phases the reader opened, keyed by row id then section id. */
  function thinkingRowOpen(rowId: string): string[] {
    return phoneThinkingOpen().filter((key) => key.startsWith(`${rowId}::`));
  }

  function toggleThinkingSection(rowId: string, section: ThinkingSection): void {
    const key = `${rowId}::${section.id}`;
    phoneThinkingOpen.update((keys) =>
      keys.includes(key) ? keys.filter((entry) => entry !== key) : [...keys, key],
    );
  }

  /** An answer's prose, with any mermaid fence shown as the shape it describes. */
  function renderAnswerText(row: PhoneMessageRow): JSX.Element {
    const segments = segmentMarkdown(row.text);
    if (segments.length === 1 && segments[0]!.kind === "markdown") {
      return (
        <TextView
          markdown={row.text}
          options={row.streaming ? { streaming: true } : undefined}
          selectable
          class={messageTextClass(phoneAppearance().textScale)}
        />
      );
    }
    return (
      <View class="gap-1">
        {segments.map((segment) =>
          segment.kind === "mermaid" ? (
            renderDiagram(segment.text)
          ) : (
            <TextView
              markdown={segment.text}
              options={row.streaming ? { streaming: true } : undefined}
              selectable
              class={messageTextClass(phoneAppearance().textScale)}
            />
          )
        )}
      </View>
    );
  }

  /**
   * A chain of boxes with the arrows between them. Anything the parser will not
   * draw shows its source instead — a wrong picture reads as a wrong answer.
   */
  function renderDiagram(source: string): JSX.Element {
    const flow = parseMermaidFlow(source);
    if (!flow) {
      return (
        <View class="gap-1 rounded-(--radius) border border-border bg-muted p-2">
          <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">Diagram (source)</Text>
          <Text class="font-mono text-[10px] text-muted-foreground">{source}</Text>
        </View>
      );
    }
    const arrow = flow.direction === "right" ? "→" : flow.direction === "left" ? "←" : flow.direction === "up" ? "↑" : "↓";
    return (
      <View class="gap-0.5 rounded-(--radius) border border-border bg-card p-2">
        <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">Diagram</Text>
        {flow.nodes.map((node, index) => (
          <View class="gap-0.5">
            {index > 0 ? (
              <Text class="text-[10px] text-muted-foreground">
                {`${arrow}${flow.edges[index - 1]?.label ? ` ${flow.edges[index - 1]!.label}` : ""}`}
              </Text>
            ) : null}
            <View class="rounded-(--radius) border border-border bg-muted px-2 py-1">
              <Text class="text-[11px] text-foreground">{node.label}</Text>
            </View>
          </View>
        ))}
      </View>
    );
  }

  /**
   * A turn's patch, split by file. One small file is drawn directly; anything
   * else becomes a list, because a phone cannot scroll a four-file patch and
   * still find the line it was told to look at.
   */
  function renderDiffRow(row: PhoneMessageRow): JSX.Element {
    const files = parsePatchFiles(row.text);
    if (!files.length) return <Text class="font-mono text-[11px] text-foreground">{row.text}</Text>;
    const single = files.length === 1 ? files[0]! : null;
    if (single && canRenderPatch(single.body)) return <DiffView patch={single.body} />;
    return (
      <View class="gap-1 rounded-(--radius) border border-border bg-card p-2">
        <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">{patchSummaryLine(files)}</Text>
        {files.map((file) => {
          const key = `${row.id}::${file.path}`;
          const open = phoneDiffOpen() === key;
          const renderable = canRenderPatch(file.body);
          return (
            <View class="gap-1">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="flex-1 font-mono text-[11px] text-foreground">{file.path}</Text>
                <Text class="text-[10px] text-emerald-500">+{file.additions}</Text>
                <Text class="text-[10px] text-destructive">−{file.deletions}</Text>
                <ActionButton
                  label={open ? "Hide" : "Show"}
                  onPress={() => phoneDiffOpen.set(open ? "" : key)}
                  disabled={!renderable}
                />
              </View>
              {open && renderable ? <DiffView patch={file.body} /> : null}
              {open && !renderable ? (
                <Text class="text-[10px] text-muted-foreground">
                  {file.binary ? "A binary file — open it on the Mac." : "Too large to show here — open it on the Mac."}
                </Text>
              ) : null}
            </View>
          );
        })}
      </View>
    );
  }

  function renderThinkingRow(row: PhoneMessageRow): JSX.Element {
    const content = row.thinking;
    if (!content) return <View />;
    const open = thinkingRowOpen(row.id);
    if (!showsDisclosure(content)) {
      // Prose with no phase anchors, or a snapshot that is only a tool trace.
      if (row.activityPreview) {
        return <Text class="text-[11px] text-muted-foreground">{row.activityPreview}</Text>;
      }
      const body = content.fallbackText;
      return (
        <Text class="text-xs text-muted-foreground">
          {body || (row.streaming ? "Thinking…" : "")}
        </Text>
      );
    }
    return (
      <View class="gap-1">
        {content.sections.map((section) => {
          const expanded = open.includes(`${row.id}::${section.id}`);
          return (
            <View class="gap-0.5">
              <View
                role="button"
                accessibilityLabel={`thinking-toggle-${row.id}-${section.id}`}
                onPress={() => toggleThinkingSection(row.id, section)}
                class="flex-row items-center gap-1"
              >
                <Text class="text-[11px] text-muted-foreground">
                  {expanded ? "▾" : "▸"} {thinkingSectionHeader(section)}
                </Text>
              </View>
              {expanded && section.detail ? (
                <Text class="text-[11px] text-muted-foreground">{section.detail}</Text>
              ) : null}
            </View>
          );
        })}
      </View>
    );
  }

  async function approvePhoneRetry(reviewId: string): Promise<void> {
    const active = phone();
    const selected = phoneSelected();
    if (!active || !selected || !reviewId) return;
    busy.set(true);
    phoneNotice.set(null);
    try {
      await active.approveGuardianRetry(selected.id, reviewId);
      phoneNotice.set("Retry approval sent. Check Codex before trying again.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function revertPhoneChanges(): Promise<void> {
    const active = phone();
    const selected = phoneSelected();
    if (!active || !selected) return;
    const diff = selected.revertDiff;
    if (!diff.trim()) {
      phoneNotice.set("No captured diff to undo for this task yet.");
      return;
    }
    const cwd = modelThreadCwd(selected.id);
    if (!cwd) {
      phoneNotice.set("This task has no local working directory to revert.");
      return;
    }
    busy.set(true);
    try {
      const preview = await active.revertPreview(cwd, diff);
      if (!preview.canRevert) {
        phoneNotice.set(`Cannot undo — ${revertBlockReason(preview)}`);
        return;
      }
      const result = await active.revertApply(cwd, diff);
      phoneNotice.set(revertSummary(result));
      // The diff is spent once it has been reverse-applied.
      if (result.success) await openPhoneThread({ id: selected.id, title: selected.title });
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function applyPhoneThreadSettings(): Promise<void> {
    const active = phone();
    const selected = phoneSelected();
    if (!active || !selected) return;
    const model = phoneModel().trim();
    const effort = phoneEffort().trim();
    if (!model && !effort && !phoneFastMode()) {
      phoneNotice.set("Set a model, reasoning effort or Fast mode first.");
      return;
    }
    rememberPhoneTurnOptions(selected.id);
    busy.set(true);
    try {
      await active.updateThreadSettings(selected.id, {
        model: model || undefined,
        effort: effort || undefined,
        serviceTier: phoneFastMode() ? "priority" : null,
      });
      phoneNotice.set("Task settings sent to the Mac.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  function refreshPhoneFeed(): void {
    const active = phone();
    if (!active) return;
    phoneFeed.set(active.notificationFeed().slice(0, 6));
    phonePending.set(active.pendingRequests());
    const openThread = phoneSelected();
    phoneQueued.set(openThread ? active.queuedPrompts(openThread.id) : []);
  }

  /** Photo-library picker: nsh exposes the library, not a camera capture API. */
  async function attachFromLibrary(): Promise<void> {
    try {
      const [picked] = await Picker.pickImages();
      if (!picked) return;
      const bytes = new Uint8Array(await picked.file.arrayBuffer());
      phoneImage.set(`data:${picked.file.type || "image/jpeg"};base64,${toBase64(bytes)}`);
      pushToolLine(`Attached ${picked.file.name || "image"} (${picked.size.width}×${picked.size.height})`);
    } catch (error) {
      pushToolLine(`Photo picker unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function sendPhonePromptWithImage(): Promise<void> {
    const active = phone();
    const selected = phoneSelected();
    if (!active || !selected) return;
    const dataUrl = phoneImage().trim();
    if (!dataUrl) {
      phoneNotice.set("Paste an image data URL (data:image/png;base64,…) first.");
      return;
    }
    const match = /^data:([^;]+);base64,(.*)$/.exec(dataUrl);
    if (!match) {
      phoneNotice.set("Image attachments must be pasted as data URLs.");
      return;
    }
    rememberPhoneTurnOptions(selected.id);
    busy.set(true);
    try {
      const promptText = phonePrompt().trim();
      await active.sendPromptWithImages(
        selected.id,
        promptText,
        [{ mimeType: match[1] ?? "image/png", dataBase64: match[2] ?? "" }],
        phoneMentionSelection(promptText)
      );
      phoneImage.set("");
      phonePrompt.set("");
      phoneNotice.set("Sent with an image attachment.");
      await openPhoneThread({ id: selected.id, title: selected.title } as ThreadSummary);
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function answerPendingRequest(requestId: string, questionId?: string): Promise<void> {
    const active = phone();
    const selected = phoneSelected();
    if (!active || !selected) return;
    try {
      await active.answerUserInput(selected.id, requestId, phoneAnswer(), questionId);
      phoneAnswer.set("");
      phoneNotice.set("Answer sent.");
      refreshPhoneFeed();
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    }
  }

  async function decidePendingRequest(requestId: string, decision: "approve" | "deny"): Promise<void> {
    const active = phone();
    const selected = phoneSelected();
    if (!active || !selected) return;
    try {
      await active.resolveApproval(selected.id, requestId, decision);
      phoneNotice.set(decision === "approve" ? "Approved." : "Declined.");
      refreshPhoneFeed();
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    }
  }

  async function stopPhoneTurn(): Promise<void> {
    const active = phone();
    const selected = phoneSelected();
    if (!active || !selected) return;
    impactHaptic("medium");
    try {
      await active.interruptTurn(selected.id, lastTurnId() ?? undefined);
      phoneNotice.set("Stop requested.");
    } catch (error) {
      phoneNotice.set(error instanceof Error ? error.message : String(error));
    }
  }

  // A link the system opened the app with: a sign-in call-back finishes the
  // login, a task link opens that task. Anyone can build such a link, so the id
  // is only used once the Mac confirms the task exists.
  effect(() => {
    let cancelled = false;
    let stopListening: (() => void) | null = null;
    void (async () => {
      const active = phone();
      if (!active) return;
      const handle = (url: string): void => {
        void (async () => {
          if (cancelled) return;
          try {
            if (await active.receiveGptLoginCallback(url)) {
              phoneLoginCallback.set("");
              // Offline the call-back is kept, so do not claim the sign-in landed.
              if (active.pendingGptLoginCallback()) {
                phoneNotice.set("Call-back saved. Finish the sign-in once the Mac is reachable.");
                return;
              }
              phoneLoginLink.set("");
              phoneLoginState.set("done");
              phoneNotice.set("Signed in.");
              await refreshPhoneAccount();
              return;
            }
          } catch (error) {
            phoneNotice.set(error instanceof Error ? error.message : String(error));
            return;
          }
          const threadId = threadIdFromLink(url);
          if (!threadId) return;
          const known = phoneThreads().find((thread) => thread.id === threadId);
          screen.set("chats");
          await openPhoneThread({ id: threadId, title: known?.title ?? threadId });
        })();
      };
      // The launch link also arrives as the first `open`, and a link that came
      // while nothing listened waits for this listener, so subscribing covers both.
      if (cancelled) return;
      stopListening = UrlScheme.on("open", (opened) => handle(opened.url));
    })();
    return () => {
      cancelled = true;
      stopListening?.();
      stopListening = null;
    };
  });

  effect(() => {
    let cancelled = false;
    void (async () => {
      const live = await createLivePhoneController();
      if (cancelled) return;
      const active = live.controller ?? previewPhoneController();
      phone.set(active);
      phoneLiveProblem.set(live.problem);
      if (!live.controller) {
        phoneNotice.set(live.problem ?? PHONE_PREVIEW_NOTICE);
        void refreshPhoneThreads(true);
      }
      refreshPhone();
      // The trusted Macs come from the profile on disk, so the list fills in a
      // moment after the first paint instead of waiting for a connection.
      void active.ready().then(() => {
        if (!cancelled) refreshPhone();
      });
      void restorePetPosition();
      active.onPendingChange(() => refreshPhoneFeed());
      // A turn that settles while the user is looking elsewhere should reach
      // them the way the original app does: a system notification, not a row
      // they have to find. The badge carries the count of unread finishes.
      active.onNotification((method, params) => {
        if (method === "remodex/terminal/output") refreshPhoneTerminal();
        if (method === "thread/tokenUsage/updated") {
          // Only the open task's bar is on screen; the cache holds the rest.
          const updated = typeof params.threadId === "string" ? params.threadId.trim() : "";
          if (updated && updated === phoneSelected()?.id) phoneContext.set(active.contextUsage(updated));
        }
        if (method !== "turn/completed" && method !== "turn/failed") return;
        outcomeHaptic(method);
        const threadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
        // In the foreground a banner is enough; the alert is for when nobody looks.
        const banner = finishBanner({
          method,
          threadId,
          title: phoneThreads().find((thread) => thread.id === threadId)?.title ?? null,
          failureMessage: failureMessageOf(params),
          openThreadId: phoneSelected()?.id ?? null,
        });
        phoneBanner.set(banner);
        const alert = completionAlert({
          method,
          threadId,
          openThreadId: phoneSelected()?.id ?? null,
          title: phoneThreads().find((thread) => thread.id === threadId)?.title ?? null,
          failureMessage: failureMessageOf(params),
        });
        if (!alert) return;
        // The preference is the phone's own: with alerts off the finish still
        // counts toward the badge, it just does not interrupt.
        if (phoneAlertsEnabled()) void Notifications.show(alert).catch(() => undefined);
        void Notifications.setBadge(badgeAfterFinish(unreadFinishes + 1)).catch(() => undefined);
        unreadFinishes += 1;
      });
      active.onStateChange(() => {
        refreshPhone();
        refreshPhoneFeed();
        // A login that finished on the Mac re-reads the safe snapshot here.
        if (active.accountRevision() !== accountRevisionSeen) {
          accountRevisionSeen = active.accountRevision();
          void refreshPhoneAccount();
        }
        // Fold in a settings change made on the Mac while this task is open.
        const selected = phoneSelected();
        if (selected) syncPhoneTurnSignals(selected.id);
        // A replaced thread's cached rows describe the old one, so re-read it.
        const replacedId = active.takeReplacedThread();
        if (replacedId && replacedId === phoneSelected()?.id) {
          void openPhoneThread({ id: replacedId, title: phoneSelected()?.title ?? replacedId });
        }
      });
    })();
    return () => {
      cancelled = true;
    };
  });

  // A suspended phone wakes with a socket that may already be gone; waiting for
  // the backoff timer would leave the user looking at a dead screen. The
  // original app reconnects on foreground, and so does this one.
  effect(() => {
    if (role() !== "phone") return;
    if (lifecycle() !== "active") return;
    const active = phone();
    if (!active) return;
    void active.resumeAfterBackground().catch(() => undefined);
  });
  effect(() => {
    let cancelled = false;
    void (async () => {
      const live = await createLiveController();
      if (cancelled) return;
      const active = live ?? previewController();
      controller.set(active);
      notice.set(live ? null : PREVIEW_NOTICE);
      refreshSnapshot();
      account.set(accountRows(null));
      await refreshThreads();
      await refreshAccount();
    })();
    return () => {
      cancelled = true;
    };
  });

  const summary = () => summarizeConnection(snapshot(), now());
  const pairing = () => summarizePairingPayload(pairingText(), now());
  const detailRows = () => {
    const active = controller();
    return bridgeDetailRows({
      snapshot: snapshot(),
      relayUrl: active?.settings().relayUrl ?? "",
      displayName: active?.settings().displayName ?? "",
      codexDescription: active?.codexDescription ?? "",
      now: now(),
    });
  };

  function renderBridge() {
    return (
      <View class="gap-4">
        <View class="flex-row items-center justify-between gap-3 rounded-(--radius) border border-border bg-card p-4">
          <View class="flex-1 gap-1">
            <Text class="text-base font-semibold text-card-foreground">{summary().label}</Text>
            <Text class="text-xs text-muted-foreground">{summary().hint}</Text>
          </View>
          <StatusPill label={snapshot().encrypted ? "Live" : "Waiting"} tone={summary().tone} />
        </View>

        {card("Pairing", "Scan this payload with Remodex on the iPhone.", (
          <View class="gap-2">
            <Text class="font-mono text-[11px] text-foreground">
              {pairing() ? pairing()!.expiresInLabel : "no payload"}
            </Text>
            <Scroll class="max-h-28 rounded-(--radius) border border-border bg-muted p-2">
              <Text class="font-mono text-[11px] text-muted-foreground">{pairingText()}</Text>
            </Scroll>
            <View class="flex-row gap-2">
              <ActionButton label="Copy pairing payload" onPress={() => void copyPairing()} />
              <ActionButton label="New pairing window" onPress={() => void restartBridge()} disabled={busy()} />
            </View>
          </View>
        ))}

        {card("This Mac", "What the phone sees once it connects.", (
          <DetailList rows={detailRows()} />
        ))}

        {card("Paired devices", "Removing one makes it scan a new pairing code.", (
          <View class="gap-2">
            {pairedDevices().length === 0 ? (
              <Text class="text-xs text-muted-foreground">No phones paired yet.</Text>
            ) : null}
            {pairedDevices().map((device) => (
              <View class="flex-row items-center justify-between gap-2 rounded-(--radius) border border-border bg-muted p-2">
                <View class="flex-1 gap-1">
                  <Text class="text-xs text-foreground">{device.deviceId}</Text>
                  <Text class="font-mono text-[11px] text-muted-foreground">
                    {device.fingerprint}
                    {device.connected ? " · connected" : ""}
                  </Text>
                </View>
                <ActionButton
                  label="Remove"
                  onPress={() => void forgetDevice(device.deviceId)}
                  disabled={busy()}
                />
              </View>
            ))}
            <ActionButton label="Refresh devices" onPress={() => refreshSnapshot()} />
          </View>
        ))}

        {card("Activity", "Local bridge log; nothing here is sent to the relay.", (
          <View class="gap-1">
            {recentLogLines(log(), 8).map((line) => (
              <Text class="font-mono text-[11px] text-muted-foreground">{line}</Text>
            ))}
            {log().length === 0 ? (
              <Text class="text-xs text-muted-foreground">No activity yet.</Text>
            ) : null}
          </View>
        ))}
      </View>
    );
  }

  function renderChats() {
    const selected = selectedThread();
    return (
      <View class="gap-4">
        <View class="flex-row items-center justify-between gap-3">
          <Text class="text-base font-semibold text-foreground">
            {threads().length} task{threads().length === 1 ? "" : "s"}
          </Text>
          <View class="flex-row gap-2">
            <ActionButton label="New task" onPress={() => void startTask()} disabled={busy()} />
            <ActionButton label="Refresh" onPress={() => void refreshThreads()} disabled={busy()} />
          </View>
        </View>
        <View class="gap-2">
          {threads().map((thread) => (
            <View
              role="button"
              accessibilityLabel={thread.title}
              onPress={() => void openThread(thread)}
              class="gap-1 rounded-(--radius) border border-border bg-card p-3"
            >
              <View class="flex-row items-center justify-between gap-2">
                <Text class="flex-1 text-sm font-medium text-card-foreground">{thread.title}</Text>
                <Text class="text-[11px] text-muted-foreground">{thread.updatedLabel}</Text>
              </View>
              {thread.preview ? (
                <Text class="text-xs text-muted-foreground">{thread.preview}</Text>
              ) : null}
              {thread.cwd ? (
                <Text class="font-mono text-[10px] text-muted-foreground">{thread.cwd}</Text>
              ) : null}
            </View>
          ))}
          {threads().length === 0 ? (
            <Text class="text-xs text-muted-foreground">
              {busy() ? "Loading tasks from Codex…" : "No tasks reported by Codex yet."}
            </Text>
          ) : null}
        </View>

        {selected ? (
          card(selected.title, `thread ${shortSessionId(selected.id)}`, (
            <View class="gap-1.5">
              {selected.lines.map((line) => (
                <View class="gap-0.5">
                  <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">
                    {line.role}
                  </Text>
                  <Text class="text-xs text-foreground">{line.text}</Text>
                </View>
              ))}
              {selected.lines.length === 0 ? (
                <Text class="text-xs text-muted-foreground">This task has no readable turns yet.</Text>
              ) : null}
              <Editor
                value={promptDraft()}
                onChange={(event: { value: string }) => promptDraft.set(event.value)}
                language="plaintext"
                placeholder="Ask Codex to change something…"
                lineNumbers={false}
                softWrap
                class="mt-2 h-20 rounded-(--radius) border border-border bg-muted"
              />
              <View class="flex-row gap-2">
                <ActionButton label="Send to Codex" onPress={() => void sendPrompt()} disabled={busy()} />
                <ActionButton label="Stop turn" onPress={() => void interruptTurn()} disabled={busy()} />
              </View>
            </View>
          ))
        ) : null}
      </View>
    );
  }

  function renderTools() {
    if (role() === "phone") return renderPhoneTools();
    return (
      <View class="gap-3">
        {card("Git", "Diff, log and status read straight from the bridge.", (
          <View class="gap-2">
            <View class="flex-row gap-2">
              <ActionButton label="Git status" onPress={() => void runBridgeMethod("git/status", {})} disabled={busy()} />
              <ActionButton label="Git diff" onPress={() => void runBridgeMethod("git/diff", {})} disabled={busy()} />
              <ActionButton label="Git log" onPress={() => void runBridgeMethod("git/log", {})} disabled={busy()} />
            </View>
            {gitDiff() ? <DiffView patch={gitDiff()} /> : null}
          </View>
        ))}
        {card("Managed worktrees", "Clean up the checkouts Codex cut for parallel tasks.", (
          <View class="gap-2">
            <Editor
              value={worktreeCwd()}
              language="plaintext"
              lineNumbers={false}
              placeholder="/Users/you/project"
              onChange={(event: { value: string }) => worktreeCwd.set(event.value)}
            />
            <View class="flex-row gap-2">
              <ActionButton label="List worktrees" onPress={() => void loadManagedWorktrees()} disabled={busy()} />
            </View>
            {worktreeRows().map((row) => (
              <View class="gap-1 rounded-(--radius) border border-border bg-muted p-2">
                <Text class="text-[11px] font-medium text-foreground">{worktreeLabel(row)}</Text>
                <Text class="font-mono text-[10px] text-muted-foreground">{row.path}</Text>
                <Text class={row.dirty ? "text-[10px] text-destructive" : "text-[10px] text-muted-foreground"}>
                  {worktreeStatusLine(row)}
                </Text>
                <ActionButton
                  label="Remove worktree"
                  onPress={() => void removeManagedWorktree(row.path)}
                  disabled={busy() || !canRemoveWorktree(row)}
                />
              </View>
            ))}
            {worktreeRows().length === 0 ? (
              <Text class="text-xs text-muted-foreground">No managed worktrees listed yet.</Text>
            ) : null}
          </View>
        ))}
        {card("Codex pets", "Sprite sheets the Codex desktop app installed on this Mac.", (
          <View class="flex-row gap-2">
            <ActionButton label="List pets" onPress={() => void runBridgeMethod("pet/list", {})} disabled={busy()} />
            <ActionButton label="OpenCode models" onPress={() => void runBridgeMethod("remodex/opencode/models", {})} disabled={busy()} />
          </View>
        ))}
        {card("Voice", "Transcribe WAV (24 kHz mono) or M4A audio on the Mac.", (
          <View class="gap-2">
            <Editor
              value={voiceAudio()}
              language="plaintext"
              lineNumbers={false}
              placeholder="base64 audio"
              onChange={(event: { value: string }) => voiceAudio.set(event.value)}
            />
            <ActionButton label="Transcribe" onPress={() => void transcribeVoice()} disabled={busy()} />
            {voiceResult() ? <Text class="text-xs text-foreground">{voiceResult()}</Text> : null}
          </View>
        ))}
        {card("Push", "Register this device for run-completion alerts.", (
          <View class="gap-2">
            <Editor
              value={pushToken()}
              language="plaintext"
              lineNumbers={false}
              placeholder="APNs device token"
              onChange={(event: { value: string }) => pushToken.set(event.value)}
            />
            <ActionButton label="Register device" onPress={() => void registerPush()} disabled={busy()} />
          </View>
        ))}
        {card("Terminal", "A shell on this Mac, owned by the bridge.", (
          <View class="flex-row gap-2">
            <ActionButton label="Start shell" onPress={() => void runBridgeMethod("terminal/start", {})} disabled={busy()} />
            <ActionButton label="Stop shell" onPress={() => void runBridgeMethod("terminal/stop", {})} disabled={busy()} />
            <ActionButton label="Shell status" onPress={() => void runBridgeMethod("terminal/status", {})} disabled={busy()} />
          </View>
        ))}
        {card("Command line", CLI_INSTALL_HINT, (
          <View class="gap-1">
            {CLI_COMMANDS.map((entry) => (
              <View class="gap-0.5">
                <View class="flex-row items-center gap-2">
                  <Text class="font-mono text-[11px] text-foreground">{entry.command}</Text>
                  <ActionButton
                    label="Copy"
                    onPress={() => void Clipboard.writeText(entry.command).catch(() => undefined)}
                    disabled={busy()}
                  />
                </View>
                <Text class="text-[11px] text-muted-foreground">{entry.detail}</Text>
              </View>
            ))}
          </View>
        ))}
        {card("Bridge log", "Replies for the buttons above.", (
          <View class="gap-0.5">
            {toolLines().length ? (
              toolLines().map((line) => (
                <Text class="font-mono text-[11px] text-muted-foreground">{line}</Text>
              ))
            ) : (
              <Text class="text-xs text-muted-foreground">No calls yet.</Text>
            )}
          </View>
        ))}
      </View>
    );
  }

  function renderSettings() {
    return (
      <View class="gap-4">
        {card("Relay", "The WebSocket relay the phone and this Mac meet at.", (
          <View class="gap-2">
            <Editor
              value={settingsDraft().relayUrl}
              onChange={(event: { value: string }) => settingsDraft.update((draft) => ({ ...draft, relayUrl: event.value }))}
              language="plaintext"
              lineNumbers={false}
              folding={false}
              softWrap
              class="h-10 rounded-(--radius) border border-border bg-muted"
              classes={{ content: "px-2 py-2" }}
            />
            <Text class="text-[11px] text-muted-foreground">
              Session {shortSessionId(settingsDraft().sessionId)}
            </Text>
          </View>
        ))}

        {card("Identity", "How this Mac introduces itself to the phone.", (
          <View class="gap-2">
            <Editor
              value={settingsDraft().displayName}
              onChange={(event: { value: string }) => settingsDraft.update((draft) => ({ ...draft, displayName: event.value }))}
              language="plaintext"
              lineNumbers={false}
              folding={false}
              softWrap
              class="h-10 rounded-(--radius) border border-border bg-muted"
              classes={{ content: "px-2 py-2" }}
            />
            <Text class="text-[11px] text-muted-foreground">
              Workspace: {settingsDraft().workspaceDir ?? "not set"}
            </Text>
          </View>
        ))}

        {card("ChatGPT", "Read from the Codex app-server, tokens never leave this Mac.", (
          <View class="gap-2">
            {account().map((row) => (
              <View class="flex-row items-center justify-between gap-3">
                <Text class="text-xs text-muted-foreground">{row.label}</Text>
                <Text class="text-xs text-foreground">{row.value}</Text>
              </View>
            ))}
          </View>
        ))}

        <View class="flex-row gap-2">
          <ActionButton label="Save settings" onPress={() => void saveSettings()} disabled={busy()} />
          <ActionButton label="Restart bridge" onPress={() => void restartBridge()} disabled={busy()} />
        </View>
        {savedFlash() ? (
          <Text class="font-mono text-[11px] text-muted-foreground">{savedFlash()}</Text>
        ) : null}
        <View class="flex-row gap-2">
          <ActionButton label="Check login agent" onPress={() => void refreshAgent()} disabled={busy()} />
          <ActionButton label="Install login agent" onPress={() => void installAgent()} disabled={busy()} />
          <ActionButton label="Remove login agent" onPress={() => void removeAgent()} disabled={busy()} />
        </View>
        {agentStatus() ? (
          <Text class="text-[11px] text-muted-foreground">{agentStatus()}</Text>
        ) : null}
      </View>
    );
  }


  function phoneNoticeBanner(): JSX.Element | null {
    const notice = phoneNotice();
    if (!notice) return null;
    return (
      <View class="rounded-(--radius) border border-border bg-muted p-3">
        <Text class="text-xs text-muted-foreground">{notice}</Text>
      </View>
    );
  }

  function phoneProblemBanner(): JSX.Element | null {
    const problem = phoneLiveProblem();
    if (!problem) return null;
    return (
      <View class="gap-1 rounded-(--radius) border border-rose-500/40 bg-rose-500/10 p-3">
        <Text class="text-xs text-rose-600">{problem}</Text>
        <Text class="text-[11px] text-muted-foreground">
          The panels below are a preview; nothing is sent to a Mac from this host.
        </Text>
      </View>
    );
  }

  function renderPhoneTools(): JSX.Element {
    const active = phone();
    return (
      <View class="gap-3">
        {card("Git from this phone", "Status, diff, branches, commit and push run on the Mac.", (
          <View class="gap-2">
            <Editor
              value={phoneGitFolder()}
              language="plaintext"
              lineNumbers={false}
              placeholder="Folder on the Mac (defaults to the open task's checkout)"
              onChange={(event: { value: string }) => phoneGitFolder.set(event.value)}
            />
            <View class="flex-row gap-2">
              <ActionButton label="Status" onPress={() => void runPhoneGit("git/status")} disabled={busy()} />
              <ActionButton label="Diff" onPress={() => void runPhoneGit("git/diff")} disabled={busy()} />
              <ActionButton label="Branches" onPress={() => void runPhoneGit("git/branches")} disabled={busy()} />
            </View>
            <View class="flex-row gap-2">
              <ActionButton label="Log" onPress={() => void runPhoneGit("git/log")} disabled={busy()} />
              <ActionButton label="Pull" onPress={() => void runPhoneGit("git/pull")} disabled={busy()} />
              <ActionButton label="Push" onPress={() => void runPhoneGit("git/push")} disabled={busy()} />
            </View>
            <View class="flex-row gap-2">
              <ActionButton label="Stash" onPress={() => void runPhoneGit("git/stash")} disabled={busy()} />
              <ActionButton label="Pop stash" onPress={() => void runPhoneGit("git/stashPop")} disabled={busy()} />
              <ActionButton label="Remote" onPress={() => void runPhoneGit("git/remoteUrl")} disabled={busy()} />
            </View>
            {phoneGitDiff() ? <DiffView patch={phoneGitDiff()} /> : null}
            <Editor
              value={phoneCommitMessage()}
              language="plaintext"
              lineNumbers={false}
              placeholder="Commit message"
              onChange={(event: { value: string }) => phoneCommitMessage.set(event.value)}
            />
            <ActionButton label="Commit changes" onPress={() => void commitFromPhone()} disabled={busy()} />
          </View>
        ))}
        {card("Shell on the Mac", "A shell on the Mac, streamed over the encrypted relay.", (
          <View class="gap-2">
            <DetailList
              rows={[
                {
                  label: "State",
                  value: active ? active.terminalStatus() : "Not connected",
                  mono: false,
                  tone: "neutral" as const,
                },
              ]}
            />
            <View class="flex-row flex-wrap gap-2">
              <ActionButton label="Start shell" onPress={() => void startPhoneTerminal()} disabled={busy()} />
              <ActionButton label="Shell status" onPress={() => refreshPhoneTerminalStatus()} disabled={busy()} />
              <ActionButton label="Stop shell" onPress={() => void stopPhoneTerminal()} disabled={busy()} />
              <ActionButton label="Clear output" onPress={clearPhoneTerminal} disabled={busy()} />
            </View>
            <Editor
              value={phoneTerminalDraft()}
              language="plaintext"
              lineNumbers={false}
              placeholder="ls -la"
              onChange={(event: { value: string }) => phoneTerminalDraft.set(event.value)}
            />
            <ActionButton label="Send command" onPress={() => void sendPhoneTerminal()} disabled={busy()} />
            {phoneTerminalStatus() ? (
              <Text class="text-[11px] text-muted-foreground">{phoneTerminalStatus()}</Text>
            ) : null}
            <Scroll class="max-h-56 rounded-(--radius) bg-muted p-2">
              <Text class="font-mono text-[10px] text-foreground">
                {phoneTerminalText() || "No output yet."}
              </Text>
            </Scroll>
          </View>
        ))}
        {card(
          "Voice",
          "The Mac uploads the clip to ChatGPT with your own login. nsh has no microphone, so load a clip from Files.",
          (
            <View class="gap-2">
              <View class="flex-row gap-2">
                <ActionButton label="Load clip" onPress={() => void loadVoiceClip()} disabled={busy()} />
                <ActionButton
                  label={voiceButtonState(phoneVoicePhase(), phoneSnapshot().state === "encrypted").label}
                  onPress={() => void transcribeOnPhone()}
                  disabled={
                    busy() ||
                    voiceButtonState(phoneVoicePhase(), phoneSnapshot().state === "encrypted").disabled
                  }
                />
              </View>
              <View class="flex-row gap-2">
                <ActionButton label="Prewarm" onPress={() => void runPhoneMethod("voice/prewarm", {})} disabled={busy()} />
                <ActionButton label="Auth" onPress={() => void runPhoneMethod("voice/resolveAuth", {})} disabled={busy()} />
              </View>
              {phoneVoiceClip() ? (
                <Text class="text-[11px] text-muted-foreground">{voiceClipLabel(phoneVoiceClip()!.clip)}</Text>
              ) : null}
              {phoneVoiceResult() ? <Text class="text-xs text-foreground">{phoneVoiceResult()}</Text> : null}
            </View>
          )
        )}
        {card("OpenCode", "Tasks can run on OpenCode instead of Codex; the model decides which provider.", (
          <View class="gap-2">
            <View class="flex-row gap-2">
              <ActionButton label="List models" onPress={() => void loadOpencodeModels()} disabled={busy()} />
              <ActionButton label="Health" onPress={() => void runPhoneMethod("opencode/health", {})} disabled={busy()} />
            </View>
            {phoneOpencodeModels().length ? (
              <View class="gap-2">
                <Select
                  items={opencodePickerItems(phoneOpencodeModels())}
                  value={phoneOpencodeModelId() || null}
                  placeholder="OpenCode model"
                  onChange={(event: { value: string | null }) => phoneOpencodeModelId.set(event.value ?? "")}
                />
                <Select
                  items={opencodeVariantItems(
                    phoneOpencodeModels().find((model) => model.id === phoneOpencodeModelId()) ?? null
                  )}
                  value={phoneOpencodeVariant() || null}
                  placeholder="effort"
                  onChange={(event: { value: string | null }) => phoneOpencodeVariant.set(event.value ?? "")}
                />
                <Editor
                  value={phoneOpencodeCwd()}
                  language="plaintext"
                  lineNumbers={false}
                  placeholder="Checkout path on the Mac (/repo)"
                  onChange={(event: { value: string }) => phoneOpencodeCwd.set(event.value)}
                />
                <ActionButton
                  label="Start OpenCode task"
                  onPress={() => void startOpencodeTask()}
                  disabled={busy() || !phoneOpencodeModelId()}
                />
              </View>
            ) : null}
          </View>
        ))}
        {card("Pi", "Runs a Pi session on the Mac; its tasks appear in the same list as Codex.", (
          phonePiModels().length ? (
            <View class="gap-2">
              <View class="flex-row gap-2">
                <ActionButton label="List models" onPress={() => void loadPiModels()} disabled={busy()} />
                <ActionButton label="Health" onPress={() => void runPhoneMethod("pi/health", {})} disabled={busy()} />
              </View>
              <Select
                items={piPickerItems(phonePiModels())}
                value={phonePiModelId() || null}
                placeholder="Pi model"
                onChange={(event: { value: string | null }) => phonePiModelId.set(event.value ?? "")}
              />
              <Select
                items={PI_EFFORT_ITEMS}
                value={phonePiEffort() || null}
                placeholder="thinking level"
                onChange={(event: { value: string | null }) => phonePiEffort.set(event.value ?? "")}
              />
              <Editor
                value={phonePiCwd()}
                language="plaintext"
                lineNumbers={false}
                placeholder="Checkout path on the Mac (/repo)"
                onChange={(event: { value: string }) => phonePiCwd.set(event.value)}
              />
              <ActionButton
                label="Start Pi task"
                onPress={() => void startPiTask()}
                disabled={busy() || !phonePiModelId()}
              />
            </View>
          ) : (
            <ActionButton label="Load Pi models" onPress={() => void loadPiModels()} disabled={busy()} />
          )
        ))}
        {card("Codex pets", "The sprite sheet the Codex desktop app installed on this Mac.", (
          <View class="gap-2">
            <View class="flex-row gap-2">
              <ActionButton label="Load pets" onPress={() => void loadPets()} disabled={busy()} />
              <ActionButton label="Read sheet" onPress={() => void showPet(activePet()?.id ?? phonePetId())} disabled={busy() || !phonePetId()} />
            </View>
            {phonePets().length ? (
              <View class="gap-2">
                <Select
                  items={phonePets().map((pet) => ({ value: pet.id, title: petLabel(pet) }))}
                  value={phonePetId() || null}
                  placeholder="pet"
                  onChange={(event: { value: string | null }) => void showPet(event.value ?? "")}
                />
                {activePet()?.spritesheetDataUrl ? (
                  <PetPane
                    petName={petLabel(activePet() ?? null)}
                    dataUrl={activePet()?.spritesheetDataUrl ?? ""}
                    phase={petPhaseForStatus(petStatus())}
                    status={petStatus()}
                    detail={phoneSelected()?.title ?? null}
                  />
                ) : (
                  <Text class="text-[11px] text-muted-foreground">
                    Tap the pet to load its sprite sheet.
                  </Text>
                )}
              </View>
            ) : null}
          </View>
        ))}
        {phoneNoticeBanner()}
        {card("Completion alerts", "Hand this phone's APNs token to the Mac so finished turns can reach it.", (
          <View class="gap-2">
            <Editor
              value={phonePushToken()}
              language="plaintext"
              lineNumbers={false}
              placeholder="APNs device token"
              onChange={(event: { value: string }) => phonePushToken.set(event.value)}
            />
            <Select
              items={[
                { value: "development", title: "development" },
                { value: "production", title: "production" },
              ]}
              value={phonePushEnv()}
              onChange={(event: { value: string | null }) => phonePushEnv.set(event.value ?? "development")}
            />
            <ActionButton label="Register this phone" onPress={() => void registerPhonePushToken()} disabled={busy()} />
          </View>
        ))}
        {card("Bridge replies", "Answers to the calls above, newest last.", (
          <View class="gap-0.5">
            {phoneToolLines().length ? (
              phoneToolLines().map((line) => (
                <Text class="font-mono text-[10px] text-muted-foreground">{line}</Text>
              ))
            ) : (
              <Text class="text-xs text-muted-foreground">No calls yet.</Text>
            )}
          </View>
        ))}
      </View>
    );
  }

  function renderPhone(): JSX.Element {
    const snapshot = phoneSnapshot();
    const tone = phoneTone(snapshot.state);
    if (screen() === "chats") {
      const selected = phoneSelected();
      return (
        <View class="gap-4">
          {phoneProblemBanner()}
          {phoneNoticeBanner()}
          {card("Tasks", `${phoneThreads().length} task${phoneThreads().length === 1 ? "" : "s"} on ${snapshot.displayName ?? "the Mac"}`, (
            <View class="gap-2">
              {phoneThreads().length === 0 ? (
                <Text class="text-xs text-muted-foreground">
                  {snapshot.state === "encrypted" ? "No tasks yet. Start one from Codex on the Mac." : "Pair a Mac to load its tasks."}
                </Text>
              ) : null}
              <Editor
                value={phoneSearch()}
                language="plaintext"
                lineNumbers={false}
                placeholder="Search tasks…"
                onChange={(event: { value: string }) => phoneSearch.set(event.value)}
              />
              <View class="flex-row gap-2">
                <ActionButton
                  label="Activity"
                  onPress={() => phoneGroupMode.set("activity")}
                  disabled={busy()}
                  active={phoneGroupMode() === "activity"}
                />
                <ActionButton
                  label="Projects"
                  onPress={() => phoneGroupMode.set("projects")}
                  disabled={busy()}
                  active={phoneGroupMode() === "projects"}
                />
                <ActionButton
                  label="Chats"
                  onPress={() => phoneGroupMode.set("chats")}
                  disabled={busy()}
                  active={phoneGroupMode() === "chats"}
                />
                <ActionButton
                  label="Archived"
                  onPress={() => void toggleArchived()}
                  disabled={busy()}
                  active={phoneArchived()}
                />
                <ActionButton
                  label="New task"
                  onPress={() => phoneNewTask.set(!phoneNewTask())}
                  disabled={busy()}
                  active={phoneNewTask()}
                />
              </View>
              {phoneNewTask() ? (
                <View class="gap-1 rounded-(--radius) border border-border bg-card p-3">
                  <Text class="text-[11px] text-muted-foreground">
                    Starts a Codex task on the Mac in the folder you choose.
                  </Text>
                  {phoneProjectFolders().length ? (
                    <Select
                      items={phoneProjectFolders().map((folder) => ({ value: folder, title: folder }))}
                      value={phoneNewCwd().trim() || null}
                      placeholder="folder"
                      onChange={(event: { value: string | null }) => phoneNewCwd.set(event.value ?? "")}
                    />
                  ) : null}
                  <Editor
                    value={phoneNewCwd()}
                    language="plaintext"
                    lineNumbers={false}
                    placeholder="/Users/you/project"
                    onChange={(event: { value: string }) => phoneNewCwd.set(event.value)}
                  />
                  <Text class="text-[11px] text-muted-foreground">
                    {`Starts in ${folderChoiceLabel(phoneNewCwd(), phoneHomeDir())}.`}
                  </Text>
                  <View class="flex-row flex-wrap gap-2">
                    <ActionButton
                      label={phoneFolderOpen() ? "Close folders" : "Choose on the Mac"}
                      onPress={() =>
                        phoneFolderOpen() ? phoneFolderOpen.set(false) : void openPhoneFolderPicker()
                      }
                      disabled={busy()}
                    />
                    <ActionButton label="Start task" onPress={() => void startPhoneTask()} disabled={busy()} />
                  </View>
                  {phoneFolderOpen() ? (
                    <View class="gap-2 rounded-(--radius) border border-border bg-muted p-2">
                      {phoneQuickFolders().length ? (
                        <View class="flex-row flex-wrap gap-1">
                          {phoneQuickFolders().map((folder) => (
                            <ActionButton
                              label={folder.label}
                              onPress={() => void browsePhoneFolder(folder.path)}
                              disabled={busy()}
                            />
                          ))}
                        </View>
                      ) : null}
                      <Text class="font-mono text-[11px] text-muted-foreground">
                        {shortFolderPath(phoneFolderListing()?.path ?? "", phoneHomeDir()) || "…"}
                      </Text>
                      <View class="flex-row flex-wrap gap-1">
                        {phoneFolderListing()?.parentPath ? (
                          <ActionButton
                            label="Up one level"
                            onPress={() => void browsePhoneFolder(phoneFolderListing()!.parentPath as string)}
                            disabled={busy()}
                          />
                        ) : null}
                        <ActionButton
                          label="Use this folder"
                          onPress={() => {
                            const listing = phoneFolderListing();
                            if (!listing) return;
                            phoneNewCwd.set(listing.path);
                            phoneFolderOpen.set(false);
                          }}
                          disabled={busy() || !phoneFolderListing()}
                        />
                      </View>
                      <Input
                        value={phoneFolderQuery()}
                        placeholder="Filter folders"
                        returnKeyType="done"
                        onChange={(event: { value: string }) => phoneFolderQuery.set(event.value)}
                      />
                      {matchFolderEntries(phoneFolderListing()?.entries ?? [], phoneFolderQuery()).map((entry) => (
                        <View class="flex-row items-center justify-between gap-2">
                          <Text class="flex-1 text-sm text-foreground">{entry.name}</Text>
                          <ActionButton
                            label="Open"
                            onPress={() => void browsePhoneFolder(entry.path)}
                            disabled={busy()}
                          />
                        </View>
                      ))}
                      {matchFolderEntries(phoneFolderListing()?.entries ?? [], phoneFolderQuery()).length === 0 ? (
                        <Text class="text-[11px] text-muted-foreground">No folders here.</Text>
                      ) : null}
                      <Input
                        value={phoneNewFolder()}
                        placeholder="New folder name"
                        returnKeyType="done"
                        onChange={(event: { value: string }) => phoneNewFolder.set(event.value)}
                      />
                      <ActionButton
                        label="Make folder"
                        onPress={() => void createPhoneFolder()}
                        disabled={busy() || !phoneNewFolder().trim()}
                      />
                    </View>
                  ) : null}
                </View>
              ) : null}
              {phoneArchived() ? (
                <View class="gap-1">
                  <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">Archived</Text>
                  {phoneArchivedRows().map((row) => (
                    <View class="gap-1 rounded-(--radius) border border-border bg-muted p-3">
                      <Text class="text-sm text-foreground">{row.title}</Text>
                      <Text class="text-[11px] text-muted-foreground">{row.updatedLabel}</Text>
                      <ActionButton
                        label="Restore"
                        onPress={() => void restoreArchivedThread(row.id)}
                        disabled={busy()}
                      />
                    </View>
                  ))}
                  {phoneArchivedRows().length === 0 ? (
                    <Text class="text-xs text-muted-foreground">No archived tasks on the Mac.</Text>
                  ) : null}
                </View>
              ) : null}
              {phoneTaskEmptyState() ? (
                <View class="gap-1 rounded-(--radius) border border-border bg-card p-3">
                  <Text class="text-sm font-medium text-card-foreground">{phoneTaskEmptyState()!.title}</Text>
                  <Text class="text-[11px] text-muted-foreground">{phoneTaskEmptyState()!.body}</Text>
                </View>
              ) : null}
              {phoneSidebarSections().map((group) => (
                <View class="gap-1">
                  <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">{group.label}</Text>
                  {group.rows.map((thread) => (
                    <View class="gap-1 rounded-(--radius) border border-border bg-card px-3 py-2">
                      <View
                        class="gap-1"
                        role="button"
                        accessibilityLabel={thread.title}
                        onPress={() => void openPhoneThread(thread)}
                      >
                        <View class="flex-row flex-wrap items-center gap-2">
                          <Text class="text-sm font-medium text-card-foreground">{thread.title}</Text>
                          {thread.id.startsWith("pi:") ? (
                            <Text class="text-[10px] text-muted-foreground">Pi</Text>
                          ) : null}
                          {thread.sourceLabel ? (
                            <Text class="text-[10px] text-muted-foreground">{thread.sourceLabel}</Text>
                          ) : null}
                          {thread.activityLabel ? (
                            <Text class="text-[10px] text-primary">{thread.activityLabel}</Text>
                          ) : null}
                          {phonePinned().includes(thread.id) ? (
                            <Text class="text-[10px] text-muted-foreground">Pinned</Text>
                          ) : null}
                        </View>
                        <View class="flex-row items-center gap-2">
                          <Text class="text-[11px] text-muted-foreground">{thread.preview || "open"}</Text>
                          <Text class="text-[10px] text-muted-foreground">{thread.updatedLabel}</Text>
                        </View>
                      </View>
                      <View class="flex-row flex-wrap gap-2">
                        <ActionButton
                          label={phoneRowMenu() === thread.id ? "Close" : "More"}
                          onPress={() => {
                            phoneRowRename.set("");
                            phoneRowMenu.set(phoneRowMenu() === thread.id ? "" : thread.id);
                          }}
                          disabled={busy()}
                        />
                        {phoneRowMenu() === thread.id ? (
                          <View class="flex-row flex-wrap gap-2">
                            <ActionButton
                              label={phonePinned().includes(thread.id) ? "Unpin" : "Pin"}
                              onPress={() => void togglePhonePin(thread.id)}
                              disabled={busy()}
                            />
                            <ActionButton
                              label="Rename"
                              onPress={() => {
                                phoneRename.set("");
                                phoneRowRename.set(thread.id);
                              }}
                              disabled={busy()}
                            />
                            <ActionButton label="Copy id" onPress={() => void copyPhoneSessionId(thread.id)} />
                            <ActionButton
                              label="Fork"
                              onPress={() =>
                                void forkPhoneThread({
                                  id: thread.id,
                                  title: thread.title,
                                  cwd: thread.cwd,
                                })
                              }
                              disabled={busy()}
                            />
                            <ActionButton
                              label="Archive"
                              onPress={() => void archivePhoneThread({ id: thread.id, title: thread.title }, true)}
                              disabled={busy()}
                            />
                          </View>
                        ) : null}
                      </View>
                      {phoneRowRename() === thread.id ? (
                        <View class="gap-1">
                          <Editor
                            value={phoneRename()}
                            language="plaintext"
                            lineNumbers={false}
                            placeholder="New name for this task…"
                            onChange={(event: { value: string }) => phoneRename.set(event.value)}
                          />
                          <ActionButton
                            label="Save name"
                            onPress={() => void renamePhoneThread({ id: thread.id, title: thread.title })}
                            disabled={busy()}
                          />
                        </View>
                      ) : null}
                    </View>
                  ))}
                </View>
              ))}
              <View class="flex-row gap-2">
                <ActionButton label="Refresh tasks" onPress={() => void refreshPhoneThreads()} disabled={busy()} />
              </View>
            </View>
          ))}

          {selected
            ? card(selected.title, "Live task on your Mac — send, steer, or stop it from here.", (
                <View class="gap-2">
                  <DetailList rows={selected.settings.map((row) => ({ ...row, mono: false, tone: "neutral" as const }))} />
                  {phoneBranchPicker() ? (
                    <View class="gap-1">
                      <View class="flex-row items-center justify-between">
                        <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">Branch</Text>
                        <Text class="text-[11px] font-medium text-foreground">
                          {phoneBranchPicker()?.current ?? "no branch"}
                        </Text>
                      </View>
                      <View class="flex-row flex-wrap gap-2">
                        {branchPickerRows(phoneBranchPicker()!, "")
                          .filter((row) => row.state !== "current")
                          .slice(0, 5)
                          .map((row) => (
                            <ActionButton
                              label={row.state === "elsewhere" ? `${row.branch} (in a worktree)` : row.branch}
                              onPress={() => {
                                if (row.state === "elsewhere") {
                                  phoneNotice.set(`${row.branch} is checked out in another worktree.`);
                                  return;
                                }
                                void switchPhoneBranch(row.branch);
                              }}
                              disabled={busy()}
                            />
                          ))}
                      </View>
                      <Editor
                        value={phoneNewBranch()}
                        language="plaintext"
                        lineNumbers={false}
                        placeholder="New branch name"
                        onChange={(event: { value: string }) => phoneNewBranch.set(event.value)}
                      />
                      <ActionButton label="Create branch" onPress={() => void createPhoneBranch()} disabled={busy()} />
                      <ActionButton
                        label="Reload branches"
                        onPress={() => void loadPhoneBranches(selected.cwd)}
                        disabled={busy()}
                      />
                    </View>
                  ) : null}
                  {selected.changes ? (
                    <View class="flex-row items-center justify-between rounded-(--radius) border border-border bg-card px-3 py-2">
                      <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">Changes</Text>
                      <Text class="text-[11px] font-medium text-foreground">{selected.changes}</Text>
                    </View>
                  ) : null}
                  {phoneContext() || selected ? (
                    <View class="gap-1">
                      <View class="flex-row items-center justify-between">
                        <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">Context</Text>
                        <Text
                          class={
                            contextUsageTone(phoneContext()) === "blocked"
                              ? "text-[11px] font-medium text-rose-600"
                              : contextUsageTone(phoneContext()) === "warn"
                                ? "text-[11px] font-medium text-amber-600"
                                : "text-[11px] font-medium text-foreground"
                          }
                        >
                          {contextUsageLabel(phoneContext())}
                        </Text>
                      </View>
                      <View class="h-1 w-full overflow-hidden rounded-full bg-muted">
                        <View
                          class={
                            contextUsageTone(phoneContext()) === "blocked"
                              ? "h-1 rounded-full bg-rose-500"
                              : contextUsageTone(phoneContext()) === "warn"
                                ? "h-1 rounded-full bg-amber-500"
                                : "h-1 rounded-full bg-primary"
                          }
                          style={{ width: contextUsageBarWidth(phoneContext()) }}
                        />
                      </View>
                      <Text class="text-[10px] text-muted-foreground">{contextUsageDetail(phoneContext())}</Text>
                    </View>
                  ) : null}
                  {selected.plan.length ? (
                    <View class="gap-1 rounded-(--radius) border border-border bg-card p-2">
                      <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">Plan</Text>
                      {selected.plan.map((step) => (
                        <Text class="text-xs text-foreground">
                          {`${step.status === "completed" ? "[x]" : step.status === "in_progress" ? "[~]" : "[ ]"} ${step.text}`}
                        </Text>
                      ))}
                    </View>
                  ) : null}
                  <Text class="text-[11px] text-muted-foreground">{selected.status}</Text>
                  {selected.rows.length === 0 ? (
                    <Text class="text-xs text-muted-foreground">no readable turns</Text>
                  ) : null}
                  {phoneImageView() ? (
                    <View class="gap-1 rounded-(--radius) border border-border bg-card p-2">
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">
                          {phoneImageView()?.caption ?? ""}
                        </Text>
                        <ActionButton label="Close" onPress={() => phoneImageView.set(null)} disabled={busy()} />
                      </View>
                      <Image src={phoneImageView()?.dataUrl ?? ""} />
                    </View>
                  ) : null}
                  {phoneFile() ? (
                    <View class="gap-1 rounded-(--radius) border border-border bg-card p-2">
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">
                          {phoneFile()?.header ?? ""}
                        </Text>
                        <ActionButton label="Close" onPress={() => phoneFile.set(null)} disabled={busy()} />
                      </View>
                      <Text class="text-[11px] text-foreground">{phoneFile()?.text ?? ""}</Text>
                      {phoneFile()?.footer ? (
                        <Text class="text-[10px] text-muted-foreground">{phoneFile()?.footer ?? ""}</Text>
                      ) : null}
                    </View>
                  ) : null}
                  {phoneBanner() ? (
                    <View class={bannerClasses(phoneBanner()!.tone).container}>
                      <Text class={bannerClasses(phoneBanner()!.tone).title}>{phoneBanner()!.title}</Text>
                      <Text class="text-[11px] text-muted-foreground">{phoneBanner()!.subtitle}</Text>
                      {phoneBanner()!.detailLines.map((line) => (
                        <Text class="text-[10px] text-muted-foreground">{line}</Text>
                      ))}
                      <View class="flex-row gap-2">
                        {phoneBanner()!.actionLabel ? (
                          <ActionButton
                            label={phoneBanner()!.actionLabel ?? "Open"}
                            onPress={() => {
                              const banner = phoneBanner();
                              phoneBanner.set(null);
                              if (banner) void openPhoneThread({ id: banner.threadId, title: banner.subtitle });
                            }}
                            disabled={busy()}
                          />
                        ) : null}
                        <ActionButton label="Dismiss" onPress={() => phoneBanner.set(null)} />
                      </View>
                    </View>
                  ) : null}
                  {phoneHasOlder() ? (
                    <ActionButton
                      label="Load earlier turns"
                      onPress={() => void loadOlderPhoneTurns()}
                      disabled={busy()}
                    />
                  ) : null}
                  {selected.rows.map((row) => (
                    <View class={messageRowClass(phoneAppearance().bubble)}>
                      <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">
                        {row.streaming ? `${row.label} …` : row.label}
                      </Text>
                      {row.thinking ? renderThinkingRow(row) : null}
                      {row.thinking ? null : row.text ? (
                        row.format === "markdown" ? (
                          renderAnswerText(row)
                        ) : row.format === "diff" ? (
                          renderDiffRow(row)
                        ) : row.format === "code" ? (
                          <Text class="font-mono text-[11px] text-foreground">{row.text}</Text>
                        ) : (
                          <Text class={messageTextClass(phoneAppearance().textScale)}>{row.text}</Text>
                        )
                      ) : null}
                      {row.detail ? (
                        <Text class={row.failed ? "text-[10px] text-destructive" : "text-[10px] text-muted-foreground"}>
                          {row.detail}
                        </Text>
                      ) : null}
                      {row.failed ? (
                        <ActionButton
                          label="Report error"
                          onPress={() =>
                            void copyFeedbackEmail(
                              `${row.label}: ${row.text}${row.detail ? `\n${row.detail}` : ""}`
                            )
                          }
                        />
                      ) : null}
                      {row.plan ? (
                        <View class="gap-1 rounded-(--radius) border border-sky-500/40 bg-sky-500/10 p-2">
                          <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">Proposed plan</Text>
                          <Text class={messageTextClass(phoneAppearance().textScale)}>{row.plan.body}</Text>
                          <View class="flex-row gap-2">
                            <ActionButton
                              label="Use this plan"
                              onPress={() => void usePhonePlan(row.plan)}
                              disabled={busy()}
                            />
                            <ActionButton label="Copy plan" onPress={() => void copyPhonePlan(row.plan)} />
                          </View>
                        </View>
                      ) : null}
                      {row.findings.length ? (
                        <View class="gap-1">
                          {row.findings.map((finding) => (
                            <View class="gap-0.5 rounded-(--radius) border border-border bg-card p-2">
                              <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">
                                {findingLabel(finding)}
                              </Text>
                              <Text class="text-xs font-medium text-foreground">{finding.title}</Text>
                              <Text class="text-[11px] text-muted-foreground">{finding.body}</Text>
                              <ActionButton label="Open file" onPress={() => void openPhoneFinding(finding)} />
                            </View>
                          ))}
                        </View>
                      ) : null}
                      {row.review ? (
                        <View class="gap-1">
                          <Text class="text-[10px] text-muted-foreground">{guardianRowDetail(row.review)}</Text>
                          {guardianRowCanRetry(row.review) ? (
                            <ActionButton
                              label="Approve retry"
                              onPress={() => void approvePhoneRetry(row.review?.reviewId ?? "")}
                              disabled={busy()}
                            />
                          ) : null}
                          {guardianRowNote(row.review) ? (
                            <Text class="text-[10px] text-muted-foreground">{guardianRowNote(row.review) ?? ""}</Text>
                          ) : null}
                        </View>
                      ) : null}
                      {row.text && !row.streaming ? (
                        <View class="flex-row gap-2">
                          <ActionButton label="Copy text" onPress={() => void copyPhoneRow(row)} />
                        </View>
                      ) : null}
                      {row.path ? (
                        <ActionButton
                          label={`Open ${row.path.split("/").pop() ?? row.path}`}
                          onPress={() => void openPhoneFile(row.path ?? "")}
                          disabled={busy()}
                        />
                      ) : null}
                    </View>
                  ))}
                  {phonePending().map((request) => (
                    <View class="gap-1 rounded-(--radius) border border-border bg-card p-2">
                      <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">
                        {request.method.includes("permissions")
                          ? "Permission request"
                          : request.method.includes("Approval")
                            ? "Approval needed"
                            : "Needs your answer"}
                      </Text>
                      <Text class="text-xs text-foreground">{request.method}</Text>
                      {request.method.includes("Approval") || request.method.includes("permissions") ? (
                        <View class="flex-row gap-2">
                          <ActionButton
                            label="Approve"
                            onPress={() => void decidePendingRequest(request.id, "approve")}
                            disabled={busy()}
                          />
                          <ActionButton
                            label="Decline"
                            onPress={() => void decidePendingRequest(request.id, "deny")}
                            disabled={busy()}
                          />
                        </View>
                      ) : (
                        <View class="gap-1">
                          <Editor
                            value={phoneAnswer()}
                            language="plaintext"
                            lineNumbers={false}
                            placeholder="Your answer…"
                            onChange={(event: { value: string }) => phoneAnswer.set(event.value)}
                          />
                          <ActionButton
                            label="Send answer"
                            onPress={() => void answerPendingRequest(request.id)}
                            disabled={busy()}
                          />
                        </View>
                      )}
                    </View>
                  ))}
                  <Editor
                    value={phoneImage()}
                    language="plaintext"
                    lineNumbers={false}
                    placeholder="Attach image data URL (data:image/png;base64,…)"
                    onChange={(event: { value: string }) => phoneImage.set(event.value)}
                  />
                  <View class="flex-row gap-2">
                    <ActionButton
                      label="Send with image"
                      onPress={() => void sendPhonePromptWithImage()}
                      disabled={busy()}
                    />
                    <ActionButton label="Pick photo" onPress={() => void attachFromLibrary()} disabled={busy()} />
                    <ActionButton label="Refresh feed" onPress={() => refreshPhoneFeed()} disabled={busy()} />
                  </View>
                  {phoneFeed().length ? (
                    <View class="gap-0.5 rounded-(--radius) bg-muted p-2">
                      <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">Notifications</Text>
                      {phoneFeed().map((entry) => (
                        <Text class="text-[11px] text-foreground">{entry.summary}</Text>
                      ))}
                    </View>
                  ) : null}
                  <View class="gap-1">
                    <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">
                      Mentions
                    </Text>
                    <Text class="text-[11px] text-muted-foreground">
                      {phoneMentionSummary()}
                    </Text>
                    {phoneMentionChoices().length ? (
                      <View class="flex-row flex-wrap gap-1">
                        {phoneMentionChoices().map((choice) => (
                          <ActionButton
                            label={choice.label}
                            onPress={() => insertPhoneMention(choice.token)}
                            disabled={busy()}
                          />
                        ))}
                      </View>
                    ) : null}
                    {phoneFileMatches().length ? (
                      <View class="gap-0.5 rounded-(--radius) bg-muted p-2">
                        {phoneFileMatches().map((match) => (
                          <ActionButton
                            label={`${fileMatchLabel(match)} · ${fileMatchDetail(match)}`}
                            onPress={() => attachPhoneFile(match)}
                            disabled={busy()}
                          />
                        ))}
                      </View>
                    ) : null}
                  </View>
                  {phoneQueued().length ? (
                    <View class="gap-1 rounded-(--radius) border border-border bg-card p-2">
                      <Text class="text-[11px] font-medium text-muted-foreground">
                        {queuedLabel(phoneQueued()) ?? ""}
                      </Text>
                      {queuedRows(phoneQueued()).map((row) => (
                        <View class="gap-1 rounded-(--radius) bg-muted p-2">
                          <Text class="text-[11px] text-foreground">{row.preview}</Text>
                          <View class="flex-row gap-2">
                            <ActionButton label="Edit" onPress={() => editQueuedPrompt(row.index)} disabled={busy()} />
                            <ActionButton label="Steer now" onPress={() => void steerQueuedPrompt(row.index)} disabled={busy()} />
                            <ActionButton label="Delete" onPress={() => deleteQueuedPrompt(row.index)} disabled={busy()} />
                          </View>
                        </View>
                      ))}
                      <Text class="text-[10px] text-muted-foreground">{queuedHint(phoneQueued()) ?? ""}</Text>
                    </View>
                  ) : null}
                  <Editor
                    value={phonePrompt()}
                    language="plaintext"
                    lineNumbers={false}
                    softWrap={true}
                    placeholder="Ask Codex to do something… (@skill, @plugin, @src/file.ts)"
                    onChange={(event: { value: string }) => {
                      phonePrompt.set(event.value);
                      void searchPhoneFiles(event.value);
                    }}
                  />
                  {phoneSlashChoices().length ? (
                    <View class="gap-1 rounded-(--radius) border border-border bg-card p-2">
                      {phoneSlashChoices().map((command) => (
                        <ActionButton
                          label={slashCommandLabel(command)}
                          onPress={() => void chooseSlashCommand(command)}
                          disabled={busy()}
                        />
                      ))}
                      <Text class="text-[10px] text-muted-foreground">{phoneSlashChoices()[0]?.subtitle ?? ""}</Text>
                    </View>
                  ) : null}
                  <View class="flex-row gap-2">
                    <ActionButton label="Send to Codex" onPress={() => void sendPhonePrompt()} disabled={busy()} />
                    <ActionButton label="Stop turn" onPress={() => void stopPhoneTurn()} disabled={busy()} />
                    <ActionButton
                      label="Compact"
                      onPress={() => {
                        const open = phoneSelected();
                        if (open) void compactPhoneThread({ id: open.id, title: open.title });
                      }}
                      disabled={busy()}
                    />
                    <ActionButton
                      label="Undo changes"
                      onPress={() => void revertPhoneChanges()}
                      disabled={busy() || !selected.revertDiff.trim()}
                    />
                  </View>
                  {card("Review", "The reviewer runs inline, so its findings land in this task.", (
                    <View class="gap-2">
                      <View class="flex-row flex-wrap gap-2">
                        <ActionButton
                          label="Review current changes"
                          onPress={() => void startPhoneReview({ type: "uncommittedChanges" })}
                          disabled={busy()}
                        />
                      </View>
                      <Input
                        value={phoneReviewBranch()}
                        placeholder="Base branch (optional)"
                        returnKeyType="done"
                        onChange={(event: { value: string }) => phoneReviewBranch.set(event.value)}
                      />
                      <View class="flex-row flex-wrap gap-2">
                        <ActionButton
                          label="Review against branch"
                          onPress={() => {
                            const target = reviewTargetFromBranch(phoneReviewBranch());
                            if (!target) {
                              phoneNotice.set("Choose a base branch before starting this review.");
                              return;
                            }
                            void startPhoneReview(target);
                          }}
                          disabled={busy()}
                        />
                      </View>
                    </View>
                  ))}
                  {card("Fork", "A fork keeps this conversation; a worktree fork moves the copy into a new branch.", (
                    <View class="gap-2">
                      <View class="flex-row flex-wrap gap-2">
                        <ActionButton
                          label="Fork into local"
                          onPress={() =>
                            void forkPhoneThread({
                              id: selected.id,
                              title: selected.title,
                              cwd: selected.cwd,
                            })
                          }
                          disabled={busy()}
                        />
                      </View>
                      <Input
                        value={phoneForkBranch()}
                        placeholder={forkBranchName({ id: selected.id, title: selected.title })}
                        returnKeyType="done"
                        onChange={(event: { value: string }) => phoneForkBranch.set(event.value)}
                      />
                      <View class="flex-row flex-wrap gap-2">
                        <ActionButton
                          label="Fork into new worktree"
                          onPress={() =>
                            void forkPhoneThread(
                              { id: selected.id, title: selected.title, cwd: selected.cwd },
                              "newWorktree"
                            )
                          }
                          disabled={busy()}
                        />
                      </View>
                    </View>
                  ))}
                  {card("Goal", phoneGoal() ? goalChip(phoneGoal()!) : "No goal — set one to keep Codex working on it.", (
                    <View class="gap-2">
                      <Text class="text-[11px] text-muted-foreground">
                        {phoneGoal()
                          ? goalUsageSummary(phoneGoal()!)
                          : "A goal the Mac keeps in view; active goals continue on their own."}
                      </Text>
                      <Editor testID="goal-objective" accessibilityLabel="Goal objective"
                        value={phoneGoalObjective()}
                        language="plaintext"
                        lineNumbers={false}
                        softWrap={true}
                        placeholder="What should Codex keep working on?"
                        onChange={(event: { value: string }) => phoneGoalObjective.set(event.value)}
                      />
                      <View class="flex-row flex-wrap gap-2">
                        <ActionButton
                          label={phoneGoal() ? "Save goal" : "Start goal"}
                          onPress={() => void changePhoneGoal(phoneGoal() ? "edit" : "start")}
                          disabled={busy() || phoneGoalBusy()}
                        />
                        {phoneGoal()?.status === "active" ? (
                          <ActionButton
                            label="Pause goal"
                            onPress={() => void changePhoneGoal("pause")}
                            disabled={busy() || phoneGoalBusy()}
                          />
                        ) : null}
                        {phoneGoal() && goalIsResumable(phoneGoal()!) ? (
                          <ActionButton
                            label="Resume goal"
                            onPress={() => void changePhoneGoal("resume")}
                            disabled={busy() || phoneGoalBusy()}
                          />
                        ) : null}
                        {phoneGoal() ? (
                          <ActionButton
                            label="Clear goal"
                            onPress={() => void changePhoneGoal("clear")}
                            disabled={busy() || phoneGoalBusy()}
                          />
                        ) : null}
                      </View>
                      <View class="flex-row gap-2">
                        <Editor testID="goal-budget" accessibilityLabel="Goal budget"
                          value={phoneGoalBudget()}
                          language="plaintext"
                          lineNumbers={false}
                          placeholder="Token budget (optional)"
                          onChange={(event: { value: string }) => phoneGoalBudget.set(event.value)}
                        />
                        <ActionButton
                          label="Set budget"
                          onPress={() => void changePhoneGoal("budget")}
                          disabled={busy() || phoneGoalBusy()}
                        />
                      </View>
                    </View>
                  ))}

                  {card("Git", gitStatusSummary(phoneGitState()), (
                    <View class="gap-2">
                      <Text class="text-[11px] text-muted-foreground">
                        {gitSyncLabel(phoneGitState())}
                      </Text>
                      <View class="flex-row flex-wrap gap-2">
                        {TURN_GIT_ACTIONS.map((action) => (
                          <ActionButton
                            label={action.title}
                            onPress={() => void runPhoneGitAction(action.kind)}
                            disabled={busy() || phoneGitBusy() || !gitActionEnabled(phoneGitState(), action.kind)}
                          />
                        ))}
                      </View>
                      {phoneGitProgress().length ? (
                        <View class="gap-0.5 rounded-(--radius) bg-muted p-2">
                          {phoneGitProgress().map((line) => (
                            <Text class="text-[11px] text-foreground">{line}</Text>
                          ))}
                        </View>
                      ) : null}
                      <ActionButton label="Refresh Git status" onPress={() => void refreshPhoneGit()} disabled={busy()} />
                    </View>
                  ))}

                  {card("Worktrees", worktreePanelHint(phoneWorktrees()), (
                    <View class="gap-2">
                      {phoneWorktrees().map((row) => (
                        <View class="gap-1 rounded-(--radius) border border-border bg-muted p-2">
                          <View class="flex-row flex-wrap items-center gap-2">
                            <Text class="text-[11px] font-medium text-foreground">{worktreeLabel(row)}</Text>
                            <Text class={row.dirty ? "text-[10px] text-destructive" : "text-[10px] text-muted-foreground"}>
                              {worktreeStatusLine(row)}
                            </Text>
                          </View>
                          <Text class="font-mono text-[10px] text-muted-foreground">{row.path}</Text>
                          <ActionButton
                            label="Remove"
                            onPress={() => void removePhoneWorktree(row)}
                            disabled={busy() || !canRemoveWorktree(row)}
                          />
                        </View>
                      ))}
                      <ActionButton
                        label="Refresh worktrees"
                        onPress={() => void refreshPhoneWorktrees()}
                        disabled={busy()}
                      />
                      <Editor
                        value={phoneWorktreeBranch()}
                        language="plaintext"
                        lineNumbers={false}
                        placeholder="New worktree branch, e.g. feature/login"
                        onChange={(event: { value: string }) => phoneWorktreeBranch.set(event.value)}
                      />
                      <ActionButton label="New worktree" onPress={() => void createPhoneWorktree()} disabled={busy()} />
                    </View>
                  ))}
                  <Editor
                    value={phoneSteer()}
                    language="plaintext"
                    lineNumbers={false}
                    placeholder="Steer the running turn…"
                    onChange={(event: { value: string }) => phoneSteer.set(event.value)}
                  />
                  <View class="flex-row gap-2">
                    <ActionButton label="Steer turn" onPress={() => void steerPhonePrompt()} disabled={busy()} />
                  </View>
                  <View class="flex-row gap-2">
                    <Select
                      items={modelPickerItems(phoneModels())}
                      value={phoneModel() || null}
                      placeholder="model"
                      onChange={(event: { value: string | null }) => selectPhoneModel(selected.id, event.value ?? "")}
                    />
                    <Select
                      items={effortPickerItems(phoneModels(), phoneModel())}
                      value={phoneEffort() || null}
                      placeholder="effort"
                      onChange={(event: { value: string | null }) => phoneEffort.set(event.value ?? "")}
                    />
                  </View>
                  <Select
                    items={ACCESS_ITEMS}
                    value={phoneAccess()}
                    placeholder="access"
                    onChange={(event: { value: string | null }) =>
                      void selectPhoneAccess(selected.id, (event.value ?? "on-request") as PhoneAccessMode)
                    }
                  />
                  <View class="flex-row gap-2">
                    <Toggle
                      pressed={phoneFastMode()}
                      disabled={!fastModeAllowed(selected.id)}
                      onChange={() => togglePhoneFastMode(selected.id)}
                      class="rounded-(--radius) border border-border px-2 py-1 aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                    >
                      <Text class="text-xs">Fast mode</Text>
                    </Toggle>
                    <Toggle
                      pressed={phonePlanMode()}
                      disabled={!phonePlanAvailable()}
                      onChange={() => togglePhonePlanMode(selected.id)}
                      class="rounded-(--radius) border border-border px-2 py-1 aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                    >
                      <Text class="text-xs">Plan mode</Text>
                    </Toggle>
                  </View>
                  <View class="flex-row gap-2">
                    <ActionButton label="Apply task settings" onPress={() => void applyPhoneThreadSettings()} disabled={busy()} />
                    <ActionButton label="Continue on desktop" onPress={() => void continueOnDesktop()} disabled={busy()} />
                  </View>
                  <Editor
                    value={phoneRename()}
                    language="plaintext"
                    lineNumbers={false}
                    placeholder="New name for this task…"
                    onChange={(event: { value: string }) => phoneRename.set(event.value)}
                  />
                  <View class="flex-row gap-2">
                    <ActionButton
                      label="Rename"
                      onPress={() => void renamePhoneThread({ id: selected.id, title: selected.title })}
                      disabled={busy()}
                    />
                    <ActionButton
                      label="Fork"
                      onPress={() => void forkPhoneThread({ id: selected.id, title: selected.title })}
                      disabled={busy()}
                    />
                    <ActionButton
                      label="Archive"
                      onPress={() => void archivePhoneThread({ id: selected.id, title: selected.title }, true)}
                      disabled={busy()}
                    />
                  </View>
                </View>
              ))
            : null}
        </View>
      );
    }

    if (screen() === "tools") {
      return (
        <View class="gap-4">
          {phoneProblemBanner()}
          {renderPhoneTools()}
        </View>
      );
    }

    if (screen() === "settings") {
      return (
        <View class="gap-4">
          {phoneProblemBanner()}
          {card("This phone", "Pairing identity and the Mac it trusts.", (
            <DetailList
              rows={[
                { label: "Device", value: phone()?.profileRecord().phoneDeviceId ?? "unknown", mono: true, tone: "neutral" },
                {
                  label: "Trusted Mac",
                  value: phone()?.profileRecord().trustedMac?.displayName ?? "none yet",
                  mono: false,
                  tone: phone()?.profileRecord().trustedMac ? "good" : "warn",
                },
                { label: "Relay", value: snapshot.relayUrl ?? "not resolved", mono: true, tone: "neutral" },
                { label: "Session", value: snapshot.sessionId ?? "none", mono: true, tone: "neutral" },
              ]}
            />
          ))}

          {card("ChatGPT account", "Read through the Mac bridge, never on the phone.", (
            <View class="gap-2">
              <DetailList rows={phoneAccountRows()} />
              {phoneAccountAlert() ? (
                <Text class="text-[11px] text-destructive">{phoneAccountAlert()}</Text>
              ) : null}
            </View>
          ))}

          {card("Usage limits", "Rate-limit windows reported by the Mac's Codex.", (
            <DetailList rows={phoneUsageRows()} />
          ))}

          {card("Bridge", bridgeUpdateHint(phoneBridge() ?? bridgeInfoFrom(null)), (
            <View class="gap-2">
              <DetailList
                rows={bridgeInfoRows(phoneBridge() ?? bridgeInfoFrom(null)).map((row) => ({
                  ...row,
                  mono: false,
                  tone: "neutral" as const,
                }))}
              />
              <ActionButton label="Update bridge" onPress={() => void updatePhoneBridge()} disabled={busy()} />
            </View>
          ))}

          {card("Appearance", "The app's fonts are not available here; size and tint are.", (
            <View class="gap-2">
              <DetailList
                rows={[
                  { label: "Text", value: appearanceSummary(phoneAppearance()), mono: false, tone: "neutral" },
                ]}
              />
              <View class="flex-row flex-wrap gap-1">
                {TEXT_SCALE_OPTIONS.map((option) => (
                  <ActionButton
                    label={option.label}
                    onPress={() => void setPhoneAppearance({ textScale: option.value })}
                    disabled={busy()}
                    active={phoneAppearance().textScale === option.value}
                  />
                ))}
              </View>
              <View class="flex-row flex-wrap gap-1">
                {BUBBLE_TONE_OPTIONS.map((option) => (
                  <ActionButton
                    label={option.label}
                    onPress={() => void setPhoneAppearance({ bubble: option.value })}
                    disabled={busy()}
                    active={phoneAppearance().bubble === option.value}
                  />
                ))}
              </View>
            </View>
          ))}

          {card("Completion alerts", "A system alert when a turn finishes somewhere else.", (
            <View class="gap-2">
              <DetailList
                rows={[
                  {
                    label: "Alerts",
                    value: phoneAlertsEnabled() ? "On" : "Off",
                    mono: false,
                    tone: phoneAlertsEnabled() ? "good" : "warn",
                  },
                  {
                    label: "Badge",
                    value: `${unreadFinishes} unread finish${unreadFinishes === 1 ? "" : "es"}`,
                    mono: false,
                    tone: "neutral",
                  },
                ]}
              />
              <ActionButton
                label={phoneAlertsEnabled() ? "Turn alerts off" : "Turn alerts on"}
                onPress={() => void togglePhoneAlerts()}
                disabled={busy()}
              />
            </View>
          ))}

          {card("Composer defaults", "What a new task starts with; the Mac keeps no copy.", (
            <View class="gap-2">
              <DetailList
                rows={[
                  { label: "Model", value: phoneComposerDefaults().model || "runtime default", mono: true, tone: "neutral" },
                  { label: "Reasoning", value: phoneComposerDefaults().effort || "runtime default", mono: false, tone: "neutral" },
                  { label: "Speed", value: phoneComposerDefaults().serviceTier === "fast" ? "Fast" : "Standard", mono: false, tone: "neutral" },
                  { label: "Access", value: phoneComposerDefaults().accessMode, mono: false, tone: "neutral" },
                ]}
              />
              <Editor
                value={phoneDefaultsDraft().model}
                language="plaintext"
                lineNumbers={false}
                placeholder="Model id, e.g. gpt-5.2-codex"
                onChange={(event: { value: string }) =>
                  phoneDefaultsDraft.set({ ...phoneDefaultsDraft(), model: event.value })
                }
              />
              <Editor
                value={phoneDefaultsDraft().effort}
                language="plaintext"
                lineNumbers={false}
                placeholder="Reasoning effort, e.g. medium"
                onChange={(event: { value: string }) =>
                  phoneDefaultsDraft.set({ ...phoneDefaultsDraft(), effort: event.value })
                }
              />
              <View class="flex-row gap-2">
                <ActionButton
                  label="Save model and effort"
                  onPress={() =>
                    void savePhoneDefaults({
                      model: phoneDefaultsDraft().model,
                      effort: phoneDefaultsDraft().effort,
                    })
                  }
                  disabled={busy()}
                />
                <ActionButton
                  label={phoneComposerDefaults().serviceTier === "fast" ? "Use standard speed" : "Use fast speed"}
                  onPress={() =>
                    void savePhoneDefaults({
                      serviceTier: phoneComposerDefaults().serviceTier === "fast" ? "default" : "fast",
                    })
                  }
                  disabled={busy()}
                />
              </View>
              <View class="flex-row flex-wrap gap-2">
                {ACCESS_MODE_OPTIONS.map((option) => (
                  <ActionButton
                    label={option.label}
                    active={phoneComposerDefaults().accessMode === option.value}
                    onPress={() => void savePhoneDefaults({ accessMode: option.value })}
                    disabled={busy()}
                  />
                ))}
              </View>
            </View>
          ))}

          {card(
            "Sign in with ChatGPT",
            phoneLoginState() === "pending"
              ? "A sign-in link is open. Finish it in the browser, then hand the call-back back here."
              : "Codex owns the OAuth exchange; this phone only carries the link and the call-back.",
            (
              <View class="gap-2">
                {phoneLoginState() === "pending" && phoneLoginLink() ? (
                  <Scroll class="max-h-20 rounded-(--radius) border border-border bg-muted p-2">
                    <Text class="font-mono text-[10px] text-muted-foreground">{phoneLoginLink()}</Text>
                  </Scroll>
                ) : null}
                <View class="flex-row gap-2">
                  <ActionButton
                    label={phoneLoginState() === "pending" ? "Open the link here" : "Sign in"}
                    onPress={() => (phoneLoginState() === "pending" ? void openPhoneLoginLink() : void startPhoneLogin())}
                    disabled={busy()}
                  />
                  <ActionButton label="Sign in on the Mac" onPress={() => void startPhoneLoginOnMac()} disabled={busy()} />
                </View>
                {phoneLoginState() === "pending" ? (
                  <View class="gap-2">
                    <View class="flex-row gap-2">
                      <ActionButton label="Copy link" onPress={() => void copyPhoneLoginLink()} disabled={busy()} />
                      <ActionButton label="Cancel sign-in" onPress={() => void cancelPhoneLogin()} disabled={busy()} />
                    </View>
                    <Editor
                      value={phoneLoginCallback()}
                      language="plaintext"
                      lineNumbers={false}
                      placeholder="phodex://auth/gpt/callback?code=…"
                      onChange={(event: { value: string }) => phoneLoginCallback.set(event.value)}
                    />
                    <ActionButton label="Finish sign-in" onPress={() => void completePhoneLogin()} disabled={busy()} />
                  </View>
                ) : null}
              </View>
            )
          )}

          <View class="flex-row gap-2">
            <ActionButton label="Refresh account" onPress={() => void refreshPhoneAccount()} disabled={busy()} />
            <ActionButton label="Disconnect" onPress={disconnectPhone} disabled={busy()} />
          </View>

          {card("About", "Chats stay between this phone and the Mac it trusts; the relay cannot read them.", (
            <View class="gap-2">
              {HOW_IT_WORKS.map((line) => (
                <Text class="text-[11px] text-muted-foreground">{line}</Text>
              ))}
              <View class="flex-row flex-wrap gap-2">
                <ActionButton
                  label="Copy feedback email"
                  onPress={() => void copyFeedbackEmail()}
                  disabled={busy()}
                />
              </View>
              <DetailList
                rows={[
                  { label: "Build", value: APP_VERSION, mono: true, tone: "neutral" },
                  {
                    label: "Phone",
                    value: shortDeviceId(phone()?.profileRecord().phoneDeviceId ?? null),
                    mono: true,
                    tone: "neutral",
                  },
                  {
                    label: "This Mac",
                    value: shortDeviceId(phone()?.profileRecord().trustedMac?.macDeviceId ?? null),
                    mono: true,
                    tone: "neutral",
                  },
                ]}
              />
              <ActionButton
                label="Copy diagnostics"
                onPress={() => void copyPhoneDiagnostics()}
                disabled={busy()}
              />
              {phoneDiagnostics() ? (
                <Scroll class="max-h-32 rounded-(--radius) border border-border bg-muted p-2">
                  <Text class="font-mono text-[10px] text-muted-foreground">{phoneDiagnostics()}</Text>
                </Scroll>
              ) : null}
            </View>
          ))}
        </View>
      );
    }

    return (
      <View class="gap-4">
        {phoneProblemBanner()}
        <View class="flex-row items-center justify-between gap-3 rounded-(--radius) border border-border bg-card p-4">
          <View class="flex-1 gap-1">
            <Text class="text-base font-semibold text-card-foreground">{tone.label}</Text>
            <Text class="text-xs text-muted-foreground">
              {snapshot.lastError ?? (snapshot.displayName ? `Paired with ${snapshot.displayName}` : "Paste the payload the Mac shows.")}
            </Text>
          </View>
          <StatusPill label={snapshot.state === "encrypted" ? "Encrypted" : "Waiting"} tone={tone.tone} />
        </View>

        {card("First run", "Two steps, then this phone drives Codex on your Mac.", (
          <View class="gap-1">
            <Text class="text-xs text-foreground">1. In Remodex on the Mac, open Bridge and copy the pairing payload.</Text>
            <Text class="text-xs text-foreground">2. Paste it below (or rely on an already trusted Mac) and pair.</Text>
            <Text class="text-[11px] text-muted-foreground">
              {phoneSnapshot().displayName
                ? `This phone already trusts ${phoneSnapshot().displayName}.`
                : "Nothing is trusted yet — the first pairing installs the Mac identity."}
            </Text>
          </View>
        ))}
        {card("Pair with a Mac", "Paste the pairing payload shown in Remodex on the Mac.", (
          <View class="gap-2">
            <Input
              accessibilityLabel="Pairing payload"
              class="min-h-24 rounded-(--radius) border border-border bg-muted p-2 text-white placeholder:text-muted-foreground"
              value={phonePaste()}
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              placeholder='{"v":2,"relay":"wss://...","sessionId":"..."}'
              onChange={(event: { value: string }) => phonePaste.set(event.value)}
            />
            <View class="flex-row gap-2">
              <ActionButton label="Scan the code" onPress={() => void scanPairingCode()} disabled={busy()} />
              <ActionButton label="Use a picture" onPress={() => void readPairingImage()} disabled={busy()} />
            </View>
            <View class="flex-row gap-2">
              <ActionButton label="Pair with Mac" onPress={() => void pairWithMac()} disabled={busy()} />
              <ActionButton label="Reconnect" onPress={() => void pairWithMac()} disabled={busy()} />
            </View>
            {phoneSnapshot().scanNotice ? (
              <Text class="text-[11px] text-destructive">{phoneSnapshot().scanNotice}</Text>
            ) : null}
          </View>
        ))}

        {card("Trusted Mac", "Reconnects without a fresh payload.", (
          <DetailList
            rows={[
              { label: "Mac", value: snapshot.displayName ?? "none", mono: false, tone: snapshot.displayName ? "good" : "warn" },
              { label: "Relay", value: snapshot.relayUrl ?? "not resolved", mono: true, tone: "neutral" },
              { label: "Session", value: snapshot.sessionId ?? "none", mono: true, tone: "neutral" },
              {
                label: "Handshake",
                value: snapshot.state === "encrypted" ? "E2EE established" : snapshot.state,
                mono: false,
                tone: snapshot.state === "encrypted" ? "good" : "warn",
              },
            ]}
          />
        ))}

        {card("My Macs", "Switch between machines, or forget one on this phone.", (
          <View class="gap-2">
            {phoneMacs().length === 0 ? (
              <Text class="text-xs text-muted-foreground">No Macs paired yet.</Text>
            ) : null}
            {phoneMacs().map((mac) => (
              <View class="gap-1 rounded-(--radius) border border-border bg-card p-3">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="flex-1 text-sm text-card-foreground">{trustedMacName(mac)}</Text>
                  {phoneActiveMac() === mac.macDeviceId ? (
                    <Text class="text-[10px] uppercase tracking-wide text-primary">Active</Text>
                  ) : null}
                </View>
                <Text class="font-mono text-[11px] text-muted-foreground">{mac.relayUrl}</Text>
                {mac.nickname ? (
                  <Text class="text-[11px] text-muted-foreground">{`Calls itself ${mac.displayName}`}</Text>
                ) : null}
                <Input
                  value={phoneMacNicknames()[mac.macDeviceId] ?? mac.nickname ?? ""}
                  placeholder="Nickname on this phone"
                  returnKeyType="done"
                  onChange={(event: { value: string }) =>
                    phoneMacNicknames.set({ ...phoneMacNicknames(), [mac.macDeviceId]: event.value })
                  }
                />
                <View class="flex-row flex-wrap gap-2">
                  <ActionButton
                    label="Save nickname"
                    onPress={() => void renamePhoneMac(mac.macDeviceId)}
                    disabled={busy()}
                  />
                  <ActionButton
                    label="Use its own name"
                    onPress={() => void phone()?.renameMac(mac.macDeviceId, null)}
                    disabled={busy() || !mac.nickname}
                  />
                  <ActionButton
                    label="Switch"
                    onPress={() => void switchPhoneMac(mac.macDeviceId)}
                    disabled={busy() || phoneActiveMac() === mac.macDeviceId}
                  />
                  <ActionButton
                    label="Forget"
                    onPress={() => void forgetPhoneMac(mac.macDeviceId)}
                    disabled={busy()}
                  />
                </View>
              </View>
            ))}
          </View>
        ))}
        {phoneNotice() ? (
          <View class="rounded-(--radius) border border-border bg-muted p-3">
            <Text class="text-xs text-muted-foreground">{phoneNotice()}</Text>
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <View class="flex-1 gap-4 bg-background pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]">
      <View class="flex-row items-center justify-between gap-3 px-4 pt-4">
        <View class="gap-0.5">
          <Text class="text-lg font-semibold text-foreground">Remodex</Text>
          <Text class="text-[11px] text-muted-foreground">
            {role() === "mac"
              ? (controller() ? (controller()!.live ? "Bridge running on this Mac" : "Preview") : "Starting…")
              : (phoneSnapshot().state === "encrypted" ? "Phone mirroring a Mac" : "Phone client")}
          </Text>
        </View>
        <StatusPill
          label={role() === "mac" ? summary().label : phoneTone(phoneSnapshot().state).label}
          tone={role() === "mac" ? summary().tone : phoneTone(phoneSnapshot().state).tone}
        />
      </View>

      <View class="flex-row gap-2 px-4">
        <NavButton label="This Mac" active={role() === "mac"} onPress={() => role.set("mac")} />
        <NavButton label="This iPhone" active={role() === "phone"} onPress={() => role.set("phone")} />
      </View>

      <View class="flex-row gap-2 px-4">
        {(role() === "mac" ? SCREENS : PHONE_SCREENS).map((entry) => (
          <NavButton
            label={entry.label}
            active={screen() === entry.id}
            onPress={() => screen.set(entry.id)}
          />
        ))}
      </View>

      <Scroll class="flex-1 px-4 pb-4">
        <View class="gap-3">
          {role() === "mac" && notice() ? (
            <View class="rounded-(--radius) border border-border bg-muted p-3">
              <Text class="text-xs text-muted-foreground">{notice()}</Text>
            </View>
          ) : null}
          {role() === "mac" && screen() === "bridge" ? renderBridge() : null}
          {role() === "mac" && screen() === "chats" ? renderChats() : null}
          {role() === "mac" && screen() === "tools" ? renderTools() : null}
          {role() === "mac" && screen() === "settings" ? renderSettings() : null}
          {role() === "phone" ? renderPhone() : null}
          {role() === "phone" ? (
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-[11px] text-muted-foreground">
                {petCompanion() ? "The pet walks around while a task runs." : "The pet is hidden."}
              </Text>
              <ActionButton
                label={petCompanion() ? "Hide pet" : "Show pet"}
                onPress={() => petCompanion.set(!petCompanion())}
                disabled={false}
              />
            </View>
          ) : null}
        </View>
      </Scroll>
      {role() === "phone" && petCompanion() && petStageEntry()?.spritesheetDataUrl ? (
        <PetCompanion
          dataUrl={petStageEntry()!.spritesheetDataUrl!}
          petName={petLabel(petStageEntry())}
          phase={petPhaseForStatus(petStatus())}
          status={petStatus()}
          position={petPosition()}
          onMove={movePetTo}
          onPress={() => {
            const selected = phoneSelected();
            if (selected) void openPhoneThread({ id: selected.id, title: selected.title });
          }}
        />
      ) : null}
    </View>
  );
}

mount(App);
