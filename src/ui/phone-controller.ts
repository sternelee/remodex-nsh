// Phone-role controller for the nsh UI.
//
// Owns one `PhoneSession` plus the persisted profile, and exposes the small,
// UI-shaped surface App.tsx needs. Everything is injectable so the same
// controller is exercised headlessly in tests.

import type { JsonValue } from "../core/json";
import { createPhoneSession, type PhoneConnectionState, type PhoneSession } from "../client/phone-session";
import { createMemoryProfileStore, type PhoneProfile, type PhoneProfileStore } from "../client/profile";
import type { RelayConnector } from "../relay/client";
import type { HttpPost } from "../relay/trusted-session";
import { generateDeviceIdentity, importIdentity, type IdentityWithKey } from "../secure/keys";
import { parsePairingPayload, type PairingPayload } from "../secure/protocol";
import { createThreadModel, type ThreadModel } from "../client/thread-model";
import type { JsonObject } from "../core/json";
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

export interface PhoneConnectResult {
  ok: boolean;
  message: string;
}

export interface PhoneUiController {
  snapshot(): PhoneUiSnapshot;
  refresh(): void;
  /** Pairs with a pasted payload, or reconnects to the remembered Mac. */
  connect(pairingText?: string): Promise<PhoneConnectResult>;
  disconnect(): void;
  listThreads(): Promise<ThreadSummary[]>;
  openThread(threadId: string): Promise<ThreadMessageLine[]>;
  /** Structured view of one thread: kinds, plan steps, streaming, prompts. */
  threadModel(threadId: string): Promise<ThreadModel>;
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
  /** Notifications received from the Mac while connected. */
  notificationFeed(): Array<{ method: string; summary: string }>;
  openThreadModel(threadId: string): ThreadModel | null;
  sendPrompt(threadId: string, text: string): Promise<string | null>;
  /** Sends a prompt with local image attachments (base64) as `turn/start` input parts. */
  sendPromptWithImages(
    threadId: string,
    text: string,
    images: Array<{ mimeType: string; dataBase64: string; name?: string }>
  ): Promise<string | null>;
  /** Fast/plan/model/effort the next `turn/start` from this phone carries. */
  turnOptions(threadId: string): PhoneTurnOptions;
  /** Merges a subset of the turn options and returns the whole set. */
  setTurnOptions(threadId: string, patch: Partial<PhoneTurnOptions>): PhoneTurnOptions;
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
  /** Any bridge method the phone acts on directly (goals, desktop handoff, git, pets). */
  request(method: string, params?: JsonValue): Promise<JsonValue>;
  /** Fires whenever a server request arrives or is answered, so the UI can re-render. */
  onPendingChange(handler: () => void): void;
  /** Prompts typed while a turn was running, drained by the next send. */
  queuedPrompts(threadId: string): string[];
  interruptTurn(threadId: string, turnId?: string): Promise<void>;
  accountLines(): Promise<Array<{ label: string; value: string }>>;
  onStateChange(handler: (snapshot: PhoneUiSnapshot) => void): void;
  profileRecord(): PhoneProfile;
  stop(): void;
}

export interface PhoneUiControllerOptions {
  profile?: PhoneProfile;
  store?: PhoneProfileStore;
  connector: RelayConnector;
  post: HttpPost;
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
  const turnOptionsByThread = new Map<string, PhoneTurnOptions>();
  // Last model this phone saw for a task, so plan mode can inherit it.
  const lastModelByThread = new Map<string, string>();
  const feed: Array<{ method: string; summary: string }> = [];
  const pendingHandlers: Array<() => void> = [];
  function getModel(threadId: string): ThreadModel {
    const existing = models.get(threadId);
    if (existing) return existing;
    const created = createThreadModel(threadId, now);
    models.set(threadId, created);
    return created;
  }
  function turnOptionsFor(threadId: string): PhoneTurnOptions {
    return { ...(turnOptionsByThread.get(threadId) ?? defaultPhoneTurnOptions()) };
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

  function noteNotification(method: string, params: JsonObject): void {
    const threadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
    if (threadId) {
      const model = getModel(threadId);
      model.applyNotification(method, params);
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
                : method === "remodex/terminal/output"
                  ? (typeof params.data === "string" ? params.data.trimEnd() : "")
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
          displayName: session.displayName(),
          relayUrl: session.relayUrl(),
          sessionId: session.sessionId(),
          lastError: session.lastError(),
          pairingPaste: null,
        }
      : { ...emptySnapshot(), displayName: profile.trustedMac?.displayName ?? null, lastError: snapshot.lastError };
    for (const handler of handlers) handler(snapshot);
  }

  async function ensureIdentity(): Promise<IdentityWithKey> {
    if (identity) return identity;
    if (!profile.phoneDeviceId || !profile.stored.x) {
      profile = await createPhoneProfile(store);
    }
    identity = await importIdentity(profile.stored, profile.phoneDeviceId);
    return identity;
  }

  async function rememberMac(pairing: PairingPayload): Promise<void> {
    profile = {
      ...profile,
      trustedMac: {
        macDeviceId: pairing.macDeviceId,
        relayUrl: pairing.relay,
        displayName: pairing.displayName ?? "Mac",
      },
    };
    await store.save(profile).catch(() => undefined);
  }

  async function connect(pairingText?: string): Promise<PhoneConnectResult> {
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
    session.onStateChange(() => {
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
    });
    session.start();
    await session.ready();
    publish();
    const ok = session.state() === "encrypted";
    if (ok && pairing) await rememberMac(pairing);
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

  return {
    snapshot: () => snapshot,
    refresh: () => {
      publish();
    },
    connect,
    disconnect: () => {
      if (session) session.stop();
      session = null;
      publish();
    },
    listThreads: async () => {
      const current = requireSession("Loading tasks");
      const value = (await current.listThreads({ limit: 50 })) as JsonValue;
      return normalizeThreadList(value, now());
    },
    openThread: async (threadId) => {
      const current = requireSession("Opening the task");
      const value = (await current.readThread(threadId)) as JsonValue;
      return threadMessageLines(value, 40);
    },
    threadModel: async (threadId) => {
      const current = requireSession("Opening the task");
      const value = (await current.readThread(threadId)) as JsonValue;
      const model = getModel(threadId);
      model.applyThreadRead(value);
      return model;
    },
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
    turnOptions: (threadId) => turnOptionsFor(threadId),
    setTurnOptions: (threadId, patch) => {
      const next = { ...turnOptionsFor(threadId), ...patch };
      if (next.collaborationMode === "plan" && !next.model.trim()) {
        const remembered = lastModelByThread.get(threadId) ?? "";
        if (remembered) next.model = remembered;
      }
      turnOptionsByThread.set(threadId, next);
      return { ...next };
    },
    sendPrompt: async (threadId, text) => {
      const current = requireSession("Sending");
      const model = models.get(threadId);
      if (model?.isStreaming() && text.trim()) {
        const list = queued.get(threadId) ?? [];
        list.push(text.trim());
        queued.set(threadId, list);
        return null;
      }
      const value = (await current.startTurn(threadId, text, turnStartExtra(threadId))) as JsonValue;
      return readTurnId(value);
    },
    sendPromptWithImages: async (threadId, text, images) => {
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
    pendingRequests: () => (session ? session.pendingRequests() : []),
    request: (method: string, params?: JsonValue) => {
      if (!session || snapshot.state !== "encrypted") {
        return Promise.reject(new Error("This phone is not connected to a Mac yet."));
      }
      return session.rpc.request(method, params);
    },
    onPendingChange: (handler) => {
      pendingHandlers.push(handler);
    },
    interruptTurn: async (threadId, turnId) => {
      const current = requireSession("Stopping the turn");
      await current.interruptTurn(threadId, turnId);
    },
    accountLines: async () => {
      const current = requireSession("Reading the account");
      return accountRows((await current.accountStatus()) as JsonValue);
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