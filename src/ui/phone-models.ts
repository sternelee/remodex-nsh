// The runtime picker's data: which models the Mac offers, which of them can go
// Fast, and which reasoning efforts each one actually accepts.
//
// Codex's `model/list` has shipped several field spellings over time, so this
// parser stays data-driven and falls back to the same static capability table
// the iPhone app carries for older bridges.

import { asArray, asTrimmedString, isJsonObject } from "../core/json";
import type { JsonValue } from "../core/json";

/**
 * Mirrors the desktop capability table, used only when a bridge omits explicit
 * model speed metadata. Keeping it identical to the iPhone app avoids a phone
 * offering Fast for a model the other client knows cannot take it.
 */
export const STATIC_FAST_MODE_MODELS = [
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.2-codex",
  "gpt-5.2",
];

export interface PhoneModelOption {
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  supportsFastMode: boolean;
  supportedEfforts: string[];
  defaultEffort: string | null;
}

function firstRecordString(record: Record<string, JsonValue>, keys: string[]): string {
  for (const key of keys) {
    const value = asTrimmedString(record[key]);
    if (value) return value;
  }
  return "";
}

function firstBool(record: Record<string, JsonValue>, keys: string[]): boolean | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
  }
  return null;
}

function effortsFrom(value: JsonValue): string[] {
  const efforts: string[] = [];
  for (const entry of asArray(value)) {
    // A bridge may send `"low"` or `{ reasoning_effort: "low" }`.
    const effort = typeof entry === "string"
      ? entry.trim()
      : isJsonObject(entry)
        ? firstRecordString(entry, ["reasoningEffort", "reasoning_effort", "value"])
        : "";
    if (effort && !efforts.includes(effort)) efforts.push(effort);
  }
  return efforts;
}

function serviceTiers(value: JsonValue): string[] {
  return asArray(value)
    .map((entry) => (typeof entry === "string" ? entry.trim().toLowerCase() : ""))
    .filter(Boolean);
}

/** Parses one `model/list` row; an empty model name means the row is unusable. */
export function modelOptionFrom(value: JsonValue): PhoneModelOption | null {
  if (!isJsonObject(value)) return null;
  const model = firstRecordString(value, ["model", "slug", "id"]);
  if (!model) return null;
  const id = firstRecordString(value, ["id", "slug"]) || model;
  const explicitFast = firstBool(value, [
    "supportsFastMode",
    "supports_fast_mode",
    "fastMode",
    "fast_mode",
    "fastServiceTier",
    "fast_service_tier",
  ]);
  const catalogTiers = [
    ...serviceTiers(value.serviceTiers),
    ...serviceTiers(value.service_tiers),
  ];
  const additionalTiers = [
    ...serviceTiers(value.additionalSpeedTiers),
    ...serviceTiers(value.additional_speed_tiers),
  ];
  // An explicit empty modern catalog is authoritative: it says this model has no
  // Fast tier even if an older bridge's static table used to list it.
  const hasCatalog = Array.isArray(value.serviceTiers) || Array.isArray(value.service_tiers);
  // `??` is wrong here: a present-but-false catalog would stop the chain before
  // the static fallback could answer.
  const catalogSaysFast = catalogTiers.includes("fast") || additionalTiers.includes("fast");
  const supportsFastMode = explicitFast
    ?? (catalogSaysFast || (!hasCatalog && isStaticFastModel([model, id])));

  const efforts = [
    ...effortsFrom(value.supportedReasoningEfforts),
    ...effortsFrom(value.supported_reasoning_efforts),
  ];
  return {
    id,
    model,
    displayName: firstRecordString(value, ["displayName", "display_name", "name"]) || model,
    description: asTrimmedString(value.description),
    isDefault: firstBool(value, ["isDefault", "is_default"]) ?? false,
    supportsFastMode,
    supportedEfforts: efforts.filter((effort, index) => efforts.indexOf(effort) === index),
    defaultEffort: firstRecordString(value, [
      "defaultReasoningEffort",
      "default_reasoning_effort",
    ]) || null,
  };
}

function isStaticFastModel(identifiers: string[]): boolean {
  return identifiers.some((identifier) =>
    STATIC_FAST_MODE_MODELS.includes(identifier.trim().toLowerCase())
  );
}

/** Accepts `items`, `data` or `models`, the three shapes bridge versions sent. */
export function normalizeModelList(value: JsonValue): PhoneModelOption[] {
  const result = isJsonObject(value) && isJsonObject(value.result) ? value.result : value;
  if (!isJsonObject(result)) return [];
  const rows = asArray(result.items).length
    ? asArray(result.items)
    : asArray(result.data).length
      ? asArray(result.data)
      : asArray(result.models);
  const options: PhoneModelOption[] = [];
  for (const row of rows) {
    const option = modelOptionFrom(row);
    if (option && !options.some((existing) => existing.id === option.id)) options.push(option);
  }
  return options;
}

/** The row `model/list` marks as default, else the first one it sent. */
export function defaultModelId(options: PhoneModelOption[]): string | null {
  return options.find((option) => option.isDefault)?.id ?? options[0]?.id ?? null;
}

/**
 * What the picker should show: the task's stored model when the Mac still
 * offers it, else the catalog default, else whatever the task already had.
 */
export function pickModelSelection(
  options: PhoneModelOption[],
  preferred: string,
): string {
  const wanted = preferred.trim();
  if (wanted && options.some((option) => option.id === wanted || option.model === wanted)) {
    return options.find((option) => option.id === wanted || option.model === wanted)!.id;
  }
  return defaultModelId(options) ?? wanted;
}

/**
 * The Fast switch is only offered for a model that can take it, matching the
 * iPhone app's `supportsFastMode` gate on the runtime slider.
 */
export function fastModeAvailable(options: PhoneModelOption[], modelId: string): boolean {
  const option = options.find((entry) => entry.id === modelId || entry.model === modelId);
  if (!option) return false;
  return option.supportsFastMode;
}

/** Effort choices for the selected model, with `low`/`medium`/`high` as the fallback. */
export function effortChoices(options: PhoneModelOption[], modelId: string): string[] {
  const option = options.find((entry) => entry.id === modelId || entry.model === modelId);
  if (option && option.supportedEfforts.length) return [...option.supportedEfforts];
  return ["low", "medium", "high"];
}

/**
 * Codex rejects an effort a model does not support, so a stored value is
 * dropped when the catalog narrows and the model's default takes over.
 */
export function reconcileEffort(
  options: PhoneModelOption[],
  modelId: string,
  effort: string,
): string {
  const choices = effortChoices(options, modelId);
  const wanted = effort.trim();
  if (wanted && choices.includes(wanted)) return wanted;
  const option = options.find((entry) => entry.id === modelId || entry.model === modelId);
  const fallback = option?.defaultEffort ?? "";
  return fallback && choices.includes(fallback) ? fallback : "";
}

/**
 * `collaborationMode/list` is how the runtime advertises plan mode
 * (`CodexService+Connection.swift:925` probes it after the socket is usable).
 * Replies arrive as a bare array or under one of several keys, and an entry may
 * name the mode as `mode`, `name`, `id`, or be the bare string.
 */
export function supportsPlanCollaborationMode(reply: unknown): boolean {
  const record = isJsonObject(reply) ? reply : null;
  // `result` may envelope another object that carries the same keys.
  const inner = isJsonObject(record?.result) ? record.result : null;
  const candidates: unknown[] = [
    reply,
    record?.data,
    record?.modes,
    record?.collaborationModes,
    record?.collaboration_modes,
    record?.items,
    record?.result,
    inner?.data,
    inner?.modes,
    inner?.collaborationModes,
    inner?.collaboration_modes,
    inner?.items,
  ];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    for (const entry of candidate) {
      const entryRecord = isJsonObject(entry) ? entry : null;
      const name =
        asTrimmedString(entryRecord?.mode) ||
        asTrimmedString(entryRecord?.name) ||
        asTrimmedString(entryRecord?.id) ||
        asTrimmedString(entry);
      if (normalizeCollaborationModeName(name) === "plan") return true;
    }
  }
  return false;
}

/** The runtime may advertise the mode as "Plan", "plan_mode" or "plan-mode". */
export function normalizeCollaborationModeName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token && token !== "collaboration" && token !== "mode")
    .join("-");
}
