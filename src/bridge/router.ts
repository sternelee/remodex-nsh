// Inbound phone message routing.
// Mirrors phodex-bridge/src/bridge.js `handleApplicationMessage`: bridge-owned
// methods answer locally, everything else is forwarded to the Codex app-server.

import {
  MINIMUM_SUPPORTED_IOS_APP_VERSION,
  buildUpdateRequiredError,
  buildIOSAppCompatibilitySnapshot,
  classifyClientDeviceKind,
} from "./compat";
import { composeSanitizedAuthStatusFromSettledResults } from "./account";
import { handoffError, isDesktopHandoffMutation } from "./handoff-guard";

export const BRIDGE_MANAGED_REQUEST_ID_PREFIX = "bridge-managed-";
export const JSONRPC_INTERNAL_ERROR = -32000;
export const JSONRPC_INVALID_REQUEST = -32600;
export const REMODEX_RUNTIME_SETTINGS_VERSION = 2;
export const IOS_CLIENT_NAME = "codexmobile_ios";

export interface AnyRecord {
  [key: string]: unknown;
}

export function isRecord(value: unknown): value is AnyRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeNonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export interface BridgeRpcRequest {
  id?: number | string;
  method?: string;
  params?: AnyRecord;
  /** Raw wire text, forwarded byte-for-byte when the bridge has nothing to add. */
  raw: string;
}

/** Returns null for non-JSON payloads and JSON-RPC responses (no method). */
export function parseBridgeMessage(raw: string): BridgeRpcRequest | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const method = normalizeNonEmptyString(parsed.method);
  if (!method) return null;
  const request: BridgeRpcRequest = { method, raw };
  if (parsed.id !== undefined && parsed.id !== null) {
    request.id = parsed.id as number | string;
  }
  if (isRecord(parsed.params)) request.params = parsed.params;
  return request;
}

export interface BridgeErrorPayload {
  code: number;
  message: string;
  data?: AnyRecord;
}

export function buildErrorResponse(
  id: number | string | undefined,
  error: BridgeErrorPayload,
): string {
  return JSON.stringify({ id: id ?? null, error });
}

/** Normalizes a thrown error into the bridge's JSON-RPC error shape. */
export function toBridgeErrorPayload(
  error: unknown,
  defaultErrorCode = "bridge_request_failed",
): BridgeErrorPayload {
  const source = isRecord(error) ? error : {};
  const message = normalizeNonEmptyString(source.message)
    || (typeof error === "string" ? error : "")
    || "Bridge request failed.";
  const errorCode = normalizeNonEmptyString(source.errorCode) || defaultErrorCode;
  return { code: JSONRPC_INTERNAL_ERROR, message, data: { errorCode } };
}

export function buildBridgeManagedRequestId(randomHex: () => string): string {
  return `${BRIDGE_MANAGED_REQUEST_ID_PREFIX}${randomHex()}`;
}

export interface InitializeHandlerOptions {
  bridgeVersion: string | null;
  /** True when an endpoint owns the runtime and initialize must be replayed. */
  startWarm?: boolean;
  onClientDeviceKind?: (kind: string | null) => void;
  onPhoneAppVersion?: (version: string | null) => void;
  onCompatibilityWarning?: (message: string) => void;
}

export interface LiveInitializeNormalization {
  claimed: boolean;
  response: AnyRecord | null;
}

export interface BridgeInitializeController {
  readonly state: "cold" | "warm";
  isWarm(): boolean;
  /**
   * Handles an `initialize` request. Returns true when the bridge answered it
   * itself; false means "forward to Codex and remember the id".
   */
  handleInitialize(request: BridgeRpcRequest, send: (text: string) => void): boolean;
  /** `initialized` is bridge-owned only once the app-server handshake is warm. */
  handleInitialized(): boolean;
  /**
   * Rewrites a forwarded initialize reply: adds the Remodex runtime settings
   * version and repairs the app-server's "Already initialized" error.
   */
  normalizeForwardedResponse(message: AnyRecord): LiveInitializeNormalization;
  pendingInitializeIds(): string[];
}

export function createBridgeManagedInitializeResult(): AnyRecord {
  return { bridgeManaged: true, remodexRuntimeSettingsVersion: REMODEX_RUNTIME_SETTINGS_VERSION };
}

export function createInitializeController(
  options: InitializeHandlerOptions,
): BridgeInitializeController {
  const pending = new Set<string>();
  const bridgeVersion = options.bridgeVersion ?? null;
  let warm = options.startWarm === true;

  function compatibilityError(params: AnyRecord | undefined): BridgeErrorPayload | null {
    const clientInfo = isRecord(params?.clientInfo) ? params?.clientInfo : null;
    const clientName = normalizeNonEmptyString(clientInfo?.name);
    if (clientName) options.onClientDeviceKind?.(classifyClientDeviceKind(clientName));
    if (clientName !== IOS_CLIENT_NAME) return null;

    const clientVersion = normalizeNonEmptyString(clientInfo?.version);
    if (clientVersion) options.onPhoneAppVersion?.(clientVersion);

    const snapshot = buildIOSAppCompatibilitySnapshot({
      bridgeVersion,
      iosAppVersion: clientVersion || null,
    });
    if (!snapshot.requiresAppUpdate) return null;
    options.onCompatibilityWarning?.(snapshot.message);
    return buildUpdateRequiredError(
      clientVersion || null,
      bridgeVersion,
    ) as unknown as BridgeErrorPayload;
  }

  return {
    get state() {
      return warm ? "warm" : "cold";
    },
    isWarm: () => warm,
    handleInitialize(request, send) {
      if (request.id === undefined) return false;
      const error = compatibilityError(request.params);
      if (error) {
        send(JSON.stringify({ id: request.id, error }));
        return true;
      }
      if (!warm) {
        pending.add(String(request.id));
        return false;
      }
      send(JSON.stringify({ id: request.id, result: createBridgeManagedInitializeResult() }));
      return true;
    },
    handleInitialized() {
      return warm;
    },
    normalizeForwardedResponse(message) {
      if (!isRecord(message) || message.id === undefined || message.method !== undefined) {
        return { claimed: false, response: isRecord(message) ? message : null };
      }
      if (!pending.delete(String(message.id))) {
        return { claimed: false, response: message };
      }
      if (isRecord(message.result)) {
        warm = true;
        return {
          claimed: true,
          response: {
            ...message,
            result: { ...message.result, remodexRuntimeSettingsVersion: REMODEX_RUNTIME_SETTINGS_VERSION },
          },
        };
      }
      const error = isRecord(message.error) ? message.error : null;
      if (error?.code === JSONRPC_INVALID_REQUEST && error?.message === "Already initialized") {
        // A reconnect can reach the bridge before the first initialize reply
        // lands; stock app-server then rejects the duplicate. The transport is
        // healthy, so answer exactly as a fresh handshake would.
        warm = true;
        const { error: _discarded, ...rest } = message;
        return { claimed: true, response: { ...rest, result: createBridgeManagedInitializeResult() } };
      }
      return { claimed: true, response: message };
    },
    pendingInitializeIds: () => Array.from(pending),
  };
}

export interface AccountStatusReader {
  /** Reads a sanitized status snapshot, e.g. by calling account/read + getAuthStatus. */
  readStatus(): Promise<unknown>;
  openLoginOnMac?(params: AnyRecord): Promise<unknown>;
  resolveVoiceAuth?(): Promise<unknown>;
}

export const BRIDGE_ACCOUNT_METHODS = [
  "account/status/read",
  "getAuthStatus",
  "account/login/openOnMac",
  "voice/resolveAuth",
] as const;

export interface BridgeHandlerContext {
  send(text: string): void | Promise<void>;
  /** Registers async handler work so the owner can await it (tests, shutdown). */
  track?(work: Promise<unknown>): void;
  forwardToCodex(raw: string): void;
  now(): number;
  bridgeVersion: string | null;
  account: AccountStatusReader;
  commitThreadSettings?(threadId: string, settings: AnyRecord): Promise<unknown>;
  forwardThreadSettingsUpdate?(threadId: string, settings: AnyRecord): Promise<unknown>;
  /** Optional handlers appended before the final forward, e.g. git and workspace. */
  extraHandlers?: BridgeHandler[];
  /**
   * Speaks to the Codex app-server directly, so a handler can fan out without
   * re-entering the router (the Pi handler merges Codex and Pi thread lists).
   */
  codexRequest?: (
    method: string,
    params?: AnyRecord,
    options?: { timeoutMs?: number },
  ) => Promise<unknown>;
}

export type BridgeHandler = (
  request: BridgeRpcRequest,
  context: BridgeHandlerContext,
) => boolean;

export interface BridgeRouterOptions {
  bridgeVersion?: string | null;
  send: (text: string) => void | Promise<void>;
  /** Optional hook so callers can await handler work they cannot see. */
  track?: (work: Promise<unknown>) => void;
  forwardToCodex: (raw: string) => void;
  account: AccountStatusReader;
  now?: () => number;
  commitThreadSettings?: (threadId: string, settings: AnyRecord) => Promise<unknown>;
  forwardThreadSettingsUpdate?: (threadId: string, settings: AnyRecord) => Promise<unknown>;
  extraHandlers?: BridgeHandler[];
  codexRequest?: (
    method: string,
    params?: AnyRecord,
    options?: { timeoutMs?: number },
  ) => Promise<unknown>;
  /**
   * Set while a thread is being handed to the desktop app; mutations for that
   * thread are refused instead of racing the app for its rollout writer.
   */
  handoffGuard?: { isThreadHandoffInProgress(threadId: string): boolean };
  onUnhandled?: (raw: string) => void;
  /** Shared initialize controller so the transport can normalize replies. */
  initializeController?: BridgeInitializeController;
  startWarm?: boolean;
  onClientDeviceKind?: (kind: string | null) => void;
  onPhoneAppVersion?: (version: string | null) => void;
  onCompatibilityWarning?: (message: string) => void;
}

/** True for `{id, result|error}` envelopes the phone sends back to the app-server. */
export function isPhoneResponseEnvelope(raw: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!isRecord(parsed)) return false;
  const id = parsed.id;
  const hasId = typeof id === "string" || typeof id === "number";
  return hasId && parsed.method === undefined && (parsed.result !== undefined || parsed.error !== undefined);
}

export type BridgeOutcome = "handled" | "forwarded" | "ignored";

export interface BridgeRouter {
  handle(raw: string): BridgeOutcome;
  initialize: BridgeInitializeController;
  /** Normalizes a Codex reply before it leaves the bridge; null means "drop". */
  normalizeOutbound(parsed: AnyRecord): AnyRecord | null;
}

/** `thread/settings/update` is forwarded and remembered for next-turn sync. */
export function createRuntimeSettingsHandler(): BridgeHandler {
  return (request, context) => {
    if (request.method !== "thread/settings/update" || request.id === undefined) return false;
    const params = isRecord(request.params) ? request.params : {};
    const threadId = normalizeNonEmptyString(params.threadId);
    const settings: AnyRecord = { ...params };
    delete settings.threadId;

    const update = context.forwardThreadSettingsUpdate
      ? context.forwardThreadSettingsUpdate(threadId, settings)
      : context.commitThreadSettings
        ? context.commitThreadSettings(threadId, settings)
        : Promise.resolve(null);

    const reply = Promise.resolve(update)
      .then((result) => context.send(JSON.stringify({ id: request.id, result: result ?? { runtimeSettings: null } })))
      .catch((error) => context.send(
        buildErrorResponse(request.id, toBridgeErrorPayload(error, "runtime_settings_update_failed")),
      ));
    context.track?.(reply);
    return true;
  };
}

export function createAccountHandler(): BridgeHandler {
  return (request, context) => {
    const method = request.method ?? "";
    if (!(BRIDGE_ACCOUNT_METHODS as readonly string[]).includes(method)) return false;
    if (request.id === undefined) return true;

    const work = method === "account/login/openOnMac"
      ? context.account.openLoginOnMac
        ? context.account.openLoginOnMac(request.params ?? {})
        : Promise.reject(new Error("Opening the Mac login page is not supported by this bridge."))
      : method === "voice/resolveAuth"
        ? context.account.resolveVoiceAuth
          ? context.account.resolveVoiceAuth()
          : Promise.reject(new Error("Voice auth is not supported by this bridge."))
        : context.account.readStatus();

    const reply = Promise.resolve(work)
      .then((result) => context.send(JSON.stringify({ id: request.id, result: sanitizeAccountResult(method, result) })))
      .catch((error) => context.send(
        buildErrorResponse(request.id, toBridgeErrorPayload(error, "auth_status_failed")),
      ));
    context.track?.(reply);
    return true;
  };
}

/** Never let a raw app-server auth payload (which may carry a token) through. */
function sanitizeAccountResult(method: string, result: unknown): unknown {
  if (method === "account/status/read" || method === "getAuthStatus") {
    if (isRecord(result) && typeof result.status === "string") return result;
    return composeSanitizedAuthStatusFromSettledResults({
      authStatusResult: { status: "fulfilled", value: result },
    });
  }
  return result ?? null;
}

/**
 * Models whose app-server build rejects `summary` on `turn/start`; the original
 * bridge clears it instead of letting the turn fail.
 */
const MODELS_WITHOUT_REASONING_SUMMARY = ["gpt-5.3-codex-spark"];

function turnStartModel(params: AnyRecord): string {
  const collaboration = isRecord(params.collaborationMode) ? params.collaborationMode : null;
  const settings = collaboration && isRecord(collaboration.settings) ? collaboration.settings : null;
  return (normalizeNonEmptyString(params.model) || normalizeNonEmptyString(settings?.model)).toLowerCase();
}

/**
 * Mirrors the original bridge's ingress repairs for `turn/start` before Codex
 * sees the request:
 *
 * - a phone that predates runtime-settings sync gets an explicit
 *   `serviceTier: "default"`, so "inherit" and "off" stay distinguishable;
 * - `fast` becomes `priority`, and a cleared tier omits the field;
 * - the legacy top-level `model`/`effort` wins over a stale
 *   `collaborationMode.settings` copy, which Codex treats as authoritative;
 * - `summary` is cleared for models whose app-server rejects it.
 *
 * Returns the same text when nothing changed, so the forward stays byte-for-byte.
 */
export function normalizePhoneTurnStart(raw: string): string {
  const request = parseBridgeMessage(raw);
  if (!request || request.method !== "turn/start") return raw;
  const params: AnyRecord = { ...(request.params ?? {}) };
  let changed = false;

  if (
    params.remodexRuntimeSettingsVersion !== REMODEX_RUNTIME_SETTINGS_VERSION
    && !hasOwnKey(params, "serviceTier")
    && !hasOwnKey(params, "service_tier")
  ) {
    params.serviceTier = "default";
    changed = true;
  }

  if (hasOwnKey(params, "remodexRuntimeSettingsVersion")) {
    delete params.remodexRuntimeSettingsVersion;
    changed = true;
  }

  if (hasOwnKey(params, "serviceTier") && params.serviceTier != null) {
    const tier = normalizeServiceTierValue(params.serviceTier);
    if (params.serviceTier !== tier) {
      params.serviceTier = tier;
      changed = true;
    }
  } else if (hasOwnKey(params, "service_tier") && params.service_tier != null) {
    params.serviceTier = normalizeServiceTierValue(params.service_tier);
    delete params.service_tier;
    changed = true;
  } else if (hasOwnKey(params, "serviceTier")) {
    // An explicit null means "no tier": drop the field rather than send null.
    delete params.serviceTier;
    changed = true;
  }

  const model = normalizeNonEmptyString(params.model);
  const effort = normalizeNonEmptyString(params.effort);
  const collaborationKey = hasOwnKey(params, "collaborationMode")
    ? "collaborationMode"
    : hasOwnKey(params, "collaboration_mode")
      ? "collaboration_mode"
      : "";
  if (collaborationKey) {
    const collaboration = isRecord(params[collaborationKey]) ? params[collaborationKey] : null;
    const settings = collaboration && isRecord(collaboration.settings) ? collaboration.settings : null;
    if (settings) {
      const nextSettings: AnyRecord = { ...settings };
      let settingsChanged = false;
      if (model && normalizeNonEmptyString(nextSettings.model) !== model) {
        nextSettings.model = model;
        settingsChanged = true;
      }
      if (effort && normalizeNonEmptyString(nextSettings.reasoning_effort) !== effort) {
        nextSettings.reasoning_effort = effort;
        settingsChanged = true;
      }
      if (settingsChanged) {
        params[collaborationKey] = { ...collaboration, settings: nextSettings };
        changed = true;
      }
    }
  }

  if (params.summary !== "none" && MODELS_WITHOUT_REASONING_SUMMARY.includes(turnStartModel(params))) {
    params.summary = "none";
    changed = true;
  }

  if (!changed) return raw;
  // `parseBridgeMessage` keeps the wire text in `raw`; it must not travel onward
  // as a JSON-RPC member, so the envelope is rebuilt from the parsed fields.
  const { raw: _wire, params: _params, ...envelope } = request;
  return JSON.stringify({ ...envelope, params });
}

/** `fast` is the phone's word for Codex's `priority` tier; empty means Standard. */
function normalizeServiceTierValue(value: unknown): string {
  const tier = normalizeNonEmptyString(value).toLowerCase();
  return !tier || tier === "default" ? "default" : tier === "fast" ? "priority" : tier;
}

function hasOwnKey(value: AnyRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function createBridgeRouter(options: BridgeRouterOptions): BridgeRouter {
  const initialize = options.initializeController ?? createInitializeController({
    bridgeVersion: options.bridgeVersion ?? null,
    startWarm: options.startWarm,
    onClientDeviceKind: options.onClientDeviceKind,
    onPhoneAppVersion: options.onPhoneAppVersion,
    onCompatibilityWarning: options.onCompatibilityWarning,
  });

  const handlerChain: BridgeHandler[] = [
    (request, context) => {
      if (request.method === "initialize") {
        return initialize.handleInitialize(request, context.send);
      }
      if (request.method === "initialized") return initialize.handleInitialized();
      return false;
    },
    createAccountHandler(),
    createRuntimeSettingsHandler(),
    ...(options.extraHandlers ?? []),
  ];

  const context: BridgeHandlerContext = {
    send: options.send,
    track: options.track,
    forwardToCodex: (raw: string) => forward(raw),
    now: options.now ?? (() => Date.now()),
    bridgeVersion: options.bridgeVersion ?? null,
    account: options.account,
    commitThreadSettings: options.commitThreadSettings,
    forwardThreadSettingsUpdate: options.forwardThreadSettingsUpdate,
    codexRequest: options.codexRequest,
  };

  function forward(raw: string): void {
    options.forwardToCodex(normalizePhoneTurnStart(raw));
  }

  function handle(raw: string): BridgeOutcome {
    const request = parseBridgeMessage(raw);
    if (!request) {
      // A phone-issued *response* (approval decision, prompt answer) carries an id
      // and no method; it belongs to the Codex app-server, not the bridge.
      if (isPhoneResponseEnvelope(raw)) {
        forward(raw);
        return "forwarded";
      }
      options.onUnhandled?.(raw);
      return "ignored";
    }
    if (rejectHandoffMutation(request, context)) return "handled";
    for (const handler of handlerChain) {
      if (handler(request, context)) return "handled";
    }
    forward(raw);
    return "forwarded";
  }

  /**
   * The original refuses phone mutations for a thread that is mid-handoff so the
   * desktop app and this bridge never write the same rollout
   * (`phodex-bridge/src/bridge.js:1450`).
   */
  function rejectHandoffMutation(request: BridgeRpcRequest, context: BridgeHandlerContext): boolean {
    const guard = options.handoffGuard;
    if (!guard || !isDesktopHandoffMutation(request.method)) return false;
    const params = isRecord(request.params) ? request.params : {};
    const threadId =
      normalizeNonEmptyString(params.threadId) || normalizeNonEmptyString(params.thread_id);
    if (!threadId || !guard.isThreadHandoffInProgress(threadId)) return false;
    if (request.id == null) return true;
    const text = buildErrorResponse(
      request.id,
      toBridgeErrorPayload(
        handoffInProgressError(),
        "handoff_in_progress"
      )
    );
    void context.send(text);
    return true;
  }

  function normalizeOutbound(parsed: AnyRecord): AnyRecord | null {
    const normalized = initialize.normalizeForwardedResponse(parsed);
    return normalized.claimed ? normalized.response : parsed;
  }

  return { handle, initialize, normalizeOutbound };
}

export const MINIMUM_IOS_VERSION_EXPORT = MINIMUM_SUPPORTED_IOS_APP_VERSION;

function handoffInProgressError(): Error {
  return handoffError("handoff_in_progress", "Wait for Desktop handoff to finish before changing this chat.");
}
