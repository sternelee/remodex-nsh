// Canonical runtime settings shared by the app-server adapter and the phone.
// Mirrors phodex-bridge/src/codex-runtime-settings.js: missing fields inherit,
// null clears speed, and `fast` is reported to Codex as `priority`.

export const THREAD_SETTINGS_UPDATE_KEYS = [
  "approvalPolicy",
  "approvalsReviewer",
  "collaborationMode",
  "cwd",
  "effort",
  "model",
  "multiAgentMode",
  "permissions",
  "personality",
  "sandboxPolicy",
  "serviceTier",
  "summary",
] as const;

export interface RuntimeSettings {
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
}

export interface ThreadRuntimeSettings extends RuntimeSettings {
  revision: number;
  updatedAt: number;
  epoch: string;
  confirmed: boolean;
  source: string;
  turnId: string | null;
}

interface AnyRecord {
  [key: string]: unknown;
}

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: unknown, key: string): boolean {
  return isRecord(value) && Object.prototype.hasOwnProperty.call(value, key);
}

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeServiceTier(value: unknown): string | null {
  const tier = trimmed(value);
  if (!tier || tier === "default") return null;
  return tier === "fast" ? "priority" : tier;
}

/** Reads the persistent next-turn settings out of a turn/update payload. */
export function runtimeSettingsPatch(
  params: unknown = {},
  options: { authoritative?: boolean } = {},
): RuntimeSettings {
  if (!isRecord(params)) return {};
  const collaboration = isRecord(params.collaborationMode) ? params.collaborationMode
    : isRecord(params.collaboration_mode) ? params.collaboration_mode
      : {};
  const nested = isRecord(collaboration.settings) ? collaboration.settings : {};
  const patch: RuntimeSettings = {};

  const model = trimmed(params.model) || trimmed(nested.model);
  if (model) patch.model = model;

  const effortSources: Array<[unknown, string]> = [
    [params, "effort"],
    [params, "reasoningEffort"],
    [nested, "reasoning_effort"],
    [nested, "reasoningEffort"],
  ];
  for (const [source, key] of effortSources) {
    if (!hasOwn(source, key)) continue;
    const raw = (source as AnyRecord)[key];
    if (key === "effort" && raw == null && !options.authoritative) continue;
    patch.reasoningEffort = trimmed(raw) || null;
    break;
  }

  if (hasOwn(params, "serviceTier") || hasOwn(params, "service_tier")) {
    patch.serviceTier = normalizeServiceTier(
      hasOwn(params, "serviceTier") ? params.serviceTier : params.service_tier,
    );
  }

  return patch;
}

function cloneSettings<T>(value: T): T {
  if (Array.isArray(value)) return value.map((entry) => cloneSettings(entry)) as unknown as T;
  if (isRecord(value)) {
    const out: AnyRecord = {};
    for (const [key, entry] of Object.entries(value)) out[key] = cloneSettings(entry);
    return out as T;
  }
  return value;
}

/** Keeps only the fields the phone is allowed to send back to Codex. */
export function normalizeThreadSettingsUpdate(
  params: unknown,
  options: { authoritative?: boolean } = {},
): AnyRecord {
  const source = isRecord(params) ? params : {};
  const settings: AnyRecord = {};
  for (const key of THREAD_SETTINGS_UPDATE_KEYS) {
    if (hasOwn(source, key)) settings[key] = cloneSettings(source[key]);
  }
  const patch = runtimeSettingsPatch(source, options);
  if (settings.effort == null && !options.authoritative) delete settings.effort;
  if (hasOwn(patch, "serviceTier")) settings.serviceTier = patch.serviceTier;
  const collaboration = isRecord(settings.collaborationMode) ? settings.collaborationMode : null;
  if (collaboration && isRecord(collaboration.settings)) {
    if (patch.model) collaboration.settings.model = patch.model;
    if (hasOwn(patch, "reasoningEffort")) {
      collaboration.settings.reasoning_effort = patch.reasoningEffort;
    }
  }
  return settings;
}

/**
 * Reads a `thread/settings/updated` notification the app-server emitted and
 * records it as runtime truth. Returns the stored record, or null when the
 * message is something else or names no settings.
 */
export function observeThreadSettingsNotification(
  store: Pick<ThreadRuntimeSettingsStore, "observe">,
  raw: string,
): ThreadRuntimeSettings | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.method !== "thread/settings/updated") return null;
  const params = isRecord(parsed.params) ? parsed.params : {};
  const threadId = trimmed(params.threadId) || trimmed(params.thread_id);
  const settings = params.threadSettings ?? params.runtimeSettings ?? params.settings;
  if (!threadId || !isRecord(settings)) return null;
  return store.observe(threadId, settings, "runtime");
}

/** Phone-facing shape: `effort` instead of `reasoningEffort`. */
export function threadSettingsFromRuntimeSettings(settings: unknown): AnyRecord {
  const patch = runtimeSettingsPatch(settings);
  const result: AnyRecord = { ...patch };
  if (hasOwn(patch, "reasoningEffort")) {
    result.effort = patch.reasoningEffort;
    delete result.reasoningEffort;
  }
  return result;
}

/**
 * Thread rows the phone reads (`thread/list`, `thread/read`, `thread/resume`)
 * carry the stored next-turn settings, exactly like the original bridge's
 * `attachToThread`: the v2 object plus the legacy flat fields the old iOS
 * builds read, with `priority` reported back as `fast`.
 */
export function attachThreadRuntimeSettings(
  thread: unknown,
  settings: ThreadRuntimeSettings | null,
): unknown {
  if (!isRecord(thread) || !settings) return thread;
  thread.runtimeSettings = { ...settings };
  const legacy: AnyRecord = thread;
  const model = trimmed(legacy.model) || trimmed(settings.model);
  if (model) legacy.model = model;
  if (hasOwn(settings, "reasoningEffort")) legacy.reasoningEffort = settings.reasoningEffort;
  if (hasOwn(settings, "serviceTier")) {
    legacy.serviceTier = settings.serviceTier === "priority" ? "fast" : settings.serviceTier;
  }
  legacy.runtimeSettingsRevision = settings.revision;
  legacy.runtimeSettingsUpdatedAt = settings.updatedAt;
  legacy.runtimeSettingsSource = settings.source;
  return thread;
}

const THREAD_ROW_KEYS = ["data", "items", "threads"];

function threadRowId(thread: AnyRecord): string {
  return trimmed(thread.id) || trimmed(thread.threadId);
}

/**
 * Visits every thread row of a `thread/*` response once, so one traversal feeds
 * every enricher. Mirrors `forEachThreadRowInResponse` in the original bridge.
 */
export function enrichThreadRows(
  method: string,
  envelope: unknown,
  read: (threadId: string) => ThreadRuntimeSettings | null,
): unknown {
  if (!isRecord(envelope) || envelope.error) return envelope;
  const result = isRecord(envelope.result) ? envelope.result : null;
  if (!result) return envelope;
  if (method === "thread/read" || method === "thread/resume") {
    const thread = isRecord(result.thread) ? result.thread : null;
    if (thread) attachThreadRuntimeSettings(thread, read(threadRowId(thread)));
    return envelope;
  }
  const key = THREAD_ROW_KEYS.find((candidate) => Array.isArray(result[candidate]));
  if (!key) return envelope;
  for (const row of result[key] as unknown[]) {
    if (!isRecord(row)) continue;
    attachThreadRuntimeSettings(row, read(threadRowId(row)));
  }
  return envelope;
}

export interface RuntimeSettingsStoreOptions {
  now?: () => number;
  maxThreads?: number;
  maxAgeMs?: number;
  onChange?: (threadId: string, settings: ThreadRuntimeSettings) => void;
  storage?: {
    read(): string | null;
    write(content: string): void;
  };
  randomId?: () => string;
}

export interface ThreadRuntimeSettingsStore {
  get(threadId: string): ThreadRuntimeSettings | null;
  commit(threadId: string, params: unknown, options?: { source?: string; turnId?: string }): ThreadRuntimeSettings | null;
  /**
   * Records settings the app-server reported for a thread (a `thread/settings/updated`
   * notification, typically after the Mac's own window changed them). Reader-shaped:
   * it returns the stored record and never throws, so a write failure cannot
   * interrupt the live event stream.
   */
  observe(threadId: string, settings: unknown, source?: string): ThreadRuntimeSettings | null;
  forget(threadId: string): void;
  snapshot(): Record<string, ThreadRuntimeSettings>;
}

const DEFAULT_MAX_THREADS = 500;
const DEFAULT_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1_000;
const STORE_VERSION = 2;
const VALID_SOURCES = new Set(["phone", "desktop", "runtime"]);

function createDefaultRandomId(): string {
  const bytes = new Uint8Array(16);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Math.floor(Math.random() * 256);
  }
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  // RFC 4122 v4 layout, matching crypto.randomUUID() closely enough to be opaque.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function readStoredState(storage: RuntimeSettingsStoreOptions["storage"]): Record<string, ThreadRuntimeSettings> {
  if (!storage) return {};
  const raw = storage.read();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.threads)) return {};
    const threads: Record<string, ThreadRuntimeSettings> = {};
    for (const [threadId, value] of Object.entries(parsed.threads)) {
      if (isRecord(value)) threads[threadId] = value as unknown as ThreadRuntimeSettings;
    }
    return threads;
  } catch {
    return {};
  }
}

export function createThreadRuntimeSettingsStore(
  options: RuntimeSettingsStoreOptions = {},
): ThreadRuntimeSettingsStore {
  const now = options.now ?? (() => Date.now());
  const maxThreads = options.maxThreads ?? DEFAULT_MAX_THREADS;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const randomId = options.randomId ?? createDefaultRandomId;
  let state = readStoredState(options.storage);

  function prune(threads: Record<string, ThreadRuntimeSettings>): Record<string, ThreadRuntimeSettings> {
    const entries = Object.entries(threads)
      .filter(([, value]) => Number.isFinite(value.updatedAt) && now() - value.updatedAt <= maxAgeMs)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, maxThreads);
    const next: Record<string, ThreadRuntimeSettings> = {};
    for (const [threadId, value] of entries) next[threadId] = value;
    return next;
  }

  function persist(): void {
    if (!options.storage) return;
    try {
      options.storage.write(JSON.stringify({ version: STORE_VERSION, threads: state }));
    } catch {
      // Persistence failures must not break the live turn stream.
    }
  }

  function get(threadId: string): ThreadRuntimeSettings | null {
    if (typeof threadId !== "string" || !threadId.trim()) return null;
    const stored = state[threadId.trim()];
    return stored?.confirmed ? cloneSettings(stored) : null;
  }

  function commit(
    threadId: string,
    params: unknown,
    commitOptions: { source?: string; turnId?: string } = {},
  ): ThreadRuntimeSettings | null {
    const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
    const source = trimmed(commitOptions.source) || "unknown";
    if (!normalizedThreadId || !VALID_SOURCES.has(source)) return null;

    const previous = get(normalizedThreadId);
    // A patch carries only what changed, so the stored values stay underneath it —
    // `runtimeSettingsFromTurnParams` in the original does the same merge, and
    // without it a phone that sends just `serviceTier` would drop the model.
    const nextValues = {
      ...runtimeSettingsPatch(previous ?? {}),
      ...runtimeSettingsPatch(params, { authoritative: source === "runtime" }),
    };
    if (Object.keys(nextValues).length === 0) return null;

    if (
      previous
      && previous.model === nextValues.model
      && previous.reasoningEffort === nextValues.reasoningEffort
      && previous.serviceTier === nextValues.serviceTier
    ) {
      return cloneSettings(previous);
    }

    const next: ThreadRuntimeSettings = {
      ...nextValues,
      revision: Math.max(0, Number(previous?.revision) || 0) + 1,
      updatedAt: Math.max(now(), (previous?.updatedAt || 0) + 1),
      epoch: previous?.epoch || randomId(),
      confirmed: true,
      source,
      turnId: trimmed(commitOptions.turnId) || null,
    };
    state = prune({ ...state, [normalizedThreadId]: next });
    persist();
    options.onChange?.(normalizedThreadId, cloneSettings(next));
    return cloneSettings(next);
  }

  function forget(threadId: string): void {
    const normalized = typeof threadId === "string" ? threadId.trim() : "";
    if (!normalized || !hasOwn(state, normalized)) return;
    const next = { ...state };
    delete next[normalized];
    state = next;
    persist();
  }

  function observe(threadId: string, settings: unknown, source = "runtime"): ThreadRuntimeSettings | null {
    try {
      return commit(threadId, settings, { source });
    } catch {
      return get(threadId);
    }
  }

  return {
    get,
    commit,
    observe,
    forget,
    snapshot: () => cloneSettings(state),
  };
}
