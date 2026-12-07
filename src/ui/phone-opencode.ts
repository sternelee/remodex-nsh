// OpenCode models on the phone: catalog labels, tier grouping and the model a
// new task pins.
//
// The bridge answers `remodex/opencode/models` with the OpenCode provider
// catalog shaped like the desktop app's list (`{items: [...]}`), or the raw
// `{providers: [...]}` payload. This module turns either into rows a picker can
// show, and keeps the `provider/model` id the turn actually sends.

import { asArray, asObject, asTrimmedString } from "../core/json";

/** Which OpenCode plan a model belongs to; the desktop app labels these. */
export type OpencodeTier = "zen" | "go" | "free";

export interface OpencodeVariant {
  /** The key OpenCode expects on the wire; not always the effort name. */
  id: string;
  reasoningEffort: string | null;
}

export interface OpencodeModelOption {
  /** `provider/model`, exactly what `turn/start` carries. */
  id: string;
  name: string;
  providerId: string;
  providerName: string;
  tier: OpencodeTier;
  variants: OpencodeVariant[];
  defaultVariant: string | null;
}

/** Brand spellings the catalog gets wrong. */
const BRAND_TOKENS: Record<string, string> = {
  deepseek: "DeepSeek",
  glm: "GLM",
  gpt: "GPT",
  longcat: "LongCat",
  mimo: "MiMo",
  minimax: "MiniMax",
  opencode: "OpenCode",
  xai: "xAI",
};

/** `provider/model`; a bare id has no provider. */
export function splitModelId(modelId: string): { providerId: string | null; slug: string } {
  const trimmed = modelId.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return { providerId: null, slug: trimmed };
  return { providerId: trimmed.slice(0, slash), slug: trimmed.slice(slash + 1) };
}

/**
 * The tier a model id implies before the catalog loads: `opencode-go` is Go,
 * a `-free` slug is Free, everything else Zen.
 */
export function tierForModelId(modelId: string): OpencodeTier {
  const { providerId, slug } = splitModelId(modelId);
  if (providerId === "opencode-go") return "go";
  if (slug.toLowerCase().endsWith("-free")) return "free";
  return "zen";
}

/** "claude-opus-4-5" reads as 4.5; an eight-digit date stamp stays separate. */
function joinVersionTokens(tokens: string[]): string[] {
  const merged: string[] = [];
  for (const token of tokens) {
    const previous = merged[merged.length - 1];
    const isVersion =
      previous !== undefined &&
      /\d$/.test(previous) &&
      /^\d+$/.test(token) &&
      (token === "0" || !token.startsWith("0")) &&
      token.length !== 8;
    if (isVersion) merged[merged.length - 1] = `${previous}.${token}`;
    else merged.push(token);
  }
  return merged;
}

function casedToken(token: string): string {
  const lower = token.toLowerCase();
  const brand = BRAND_TOKENS[lower];
  if (brand) return brand;
  // "k2.5" -> "K2.5", "v4" -> "V4".
  if (lower.length > 1 && /^[a-z][0-9]/.test(lower)) {
    return lower.slice(0, 1).toUpperCase() + lower.slice(1);
  }
  if (!/^[a-z]/.test(token)) return token;
  return token.slice(0, 1).toUpperCase() + token.slice(1);
}

function formatTokens(tokens: string[]): string {
  return joinVersionTokens(tokens)
    .map(casedToken)
    .join(" ")
    .replace(/\bGPT (\d)/g, "GPT-$1");
}

/**
 * A readable model name: the catalog name normalized, with a trailing "Free"
 * dropped because the tier is shown beside it, and any parenthetical kept.
 */
export function modelDisplayName(catalogName: string, tier: OpencodeTier): string {
  const trimmed = catalogName.trim();
  const paren = trimmed.indexOf("(");
  const head = paren >= 0 ? trimmed.slice(0, paren) : trimmed;
  const tail = paren >= 0 ? trimmed.slice(paren) : "";
  let tokens = head.split(/[\s_-]+/).filter((token) => token.length > 0);
  if (tier === "free" && tokens.length > 1 && tokens[tokens.length - 1].toLowerCase() === "free") {
    tokens = tokens.slice(0, -1);
  }
  const label = formatTokens(tokens);
  if (!label) return trimmed;
  return tail ? `${label} ${tail}` : label;
}

/** The label for a model id whose catalog entry has not arrived yet. */
export function modelDisplayNameForId(modelId: string): string {
  const { slug } = splitModelId(modelId);
  const stripped = slug.toLowerCase().endsWith("-free") ? slug.slice(0, -"-free".length) : slug;
  const label = formatTokens(stripped.split(/[-_]+/).filter((token) => token.length > 0));
  return label || modelId;
}

export const OPENCODE_TIER_LABELS: Record<OpencodeTier, string> = {
  zen: "OpenCode Zen",
  go: "OpenCode Go",
  free: "Free",
};

/** A provider is OpenCode's own when it is one of its two resale brands. */
function isOpencodeProvider(providerId: string): boolean {
  return providerId === "opencode" || providerId === "opencode-go";
}

function variantOf(value: unknown): OpencodeVariant | null {
  const record = asObject(value);
  if (!record) return null;
  const id = asTrimmedString(record.id);
  if (!id) return null;
  return {
    id,
    reasoningEffort: asTrimmedString(record.reasoningEffort) || asTrimmedString(record.reasoning_effort) || null,
  };
}

function variantsOf(value: unknown): OpencodeVariant[] {
  const list = asArray(value);
  const variants: OpencodeVariant[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const variant = variantOf(entry);
    if (!variant || seen.has(variant.id)) continue;
    seen.add(variant.id);
    variants.push(variant);
  }
  return variants;
}

function modelFromEntry(entry: unknown): OpencodeModelOption | null {
  const record = asObject(entry);
  if (!record) return null;
  const id = asTrimmedString(record.id);
  if (!id) return null;
  const providerId = asTrimmedString(record.providerID) || asTrimmedString(record.providerId) || splitModelId(id).providerId || "";
  const tier = (asTrimmedString(record.tier) as OpencodeTier) || tierForModelId(id);
  const normalizedTier: OpencodeTier =
    tier === "go" || tier === "free" || tier === "zen" ? tier : tierForModelId(id);
  const name = asTrimmedString(record.name) || splitModelId(id).slug || id;
  return {
    id,
    name,
    providerId,
    providerName:
      asTrimmedString(record.providerName) ||
      asTrimmedString(record.provider_name) ||
      (providerId === "opencode-go" ? "OpenCode Go" : "OpenCode Zen"),
    tier: normalizedTier,
    variants: variantsOf(record.variants),
    defaultVariant:
      asTrimmedString(record.defaultVariant) || asTrimmedString(record.default_variant) || null,
  };
}

/** The raw `{providers: [{id, name, models: {...}}]}` catalog the server returns. */
function modelsFromProviders(value: unknown): OpencodeModelOption[] {
  const record = asObject(value);
  if (!record) return [];
  const providers = asArray(record.providers);
  const models: OpencodeModelOption[] = [];
  for (const entry of providers) {
    const provider = asObject(entry);
    if (!provider) continue;
    const providerId = asTrimmedString(provider.id);
    if (!isOpencodeProvider(providerId)) continue;
    const catalog = asObject(provider.models);
    if (!catalog) continue;
    for (const [modelId, rawModel] of Object.entries(catalog)) {
      const model = asObject(rawModel) ?? {};
      const id = `${providerId}/${asTrimmedString(model.id) || modelId}`;
      const tier: OpencodeTier = providerId === "opencode-go" ? "go" : freeCatalogModel(modelId, model) ? "free" : "zen";
      models.push({
        id,
        name: asTrimmedString(model.name) || modelId,
        providerId,
        providerName: asTrimmedString(provider.name) || (providerId === "opencode-go" ? "OpenCode Go" : "OpenCode Zen"),
        tier,
        variants: [],
        defaultVariant: null,
      });
    }
  }
  return models;
}

/** A model with no cost is the free tier. */
function freeCatalogModel(modelId: string, model: Record<string, unknown>): boolean {
  if (modelId.toLowerCase().endsWith("-free")) return true;
  const cost = asObject(model.cost);
  if (!cost) return false;
  const input = cost.input;
  const output = cost.output;
  return input === 0 && output === 0;
}

/**
 * The catalog in a list a picker can show. Accepts the bridge's `{items: []}`
 * shape first, then a bare array, then the provider catalogue. Sorted by
 * provider, then label.
 */
export function decodeOpencodeModels(value: unknown): OpencodeModelOption[] {
  const record = asObject(value);
  const candidates: unknown[] = [];
  if (record) {
    const items = asArray(record.items);
    if (items.length > 0) candidates.push(...items);
    else {
      const models = asArray(record.models);
      if (models.length > 0) candidates.push(...models);
      else candidates.push(...modelsFromProviders(value));
    }
  } else if (Array.isArray(value)) {
    candidates.push(...value);
  }
  const seen = new Set<string>();
  const models: OpencodeModelOption[] = [];
  for (const entry of candidates) {
    const model = modelFromEntry(entry);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return models.sort((left, right) => {
    if (left.tier !== right.tier) {
      const order: OpencodeTier[] = ["zen", "go", "free"];
      return order.indexOf(left.tier) - order.indexOf(right.tier);
    }
    const leftName = modelDisplayName(left.name, left.tier);
    const rightName = modelDisplayName(right.name, right.tier);
    return leftName.localeCompare(rightName);
  });
}

/** Picker rows: tier in the title, provider in the value's group. */
export function opencodePickerItems(models: OpencodeModelOption[]): { value: string; title: string }[] {
  return models.map((model) => ({
    value: model.id,
    title: `${modelDisplayName(model.name, model.tier)} · ${OPENCODE_TIER_LABELS[model.tier]}`,
  }));
}

/**
 * Reasoning-variant rows for one model. A model with no variants offers just
 * "Default"; a `defaultVariant` marks the row the runtime already uses.
 */
export function opencodeVariantItems(model: OpencodeModelOption | null): { value: string; title: string }[] {
  const items = [{ value: "", title: "Default effort" }];
  for (const variant of model?.variants ?? []) {
    items.push({
      value: variant.id,
      title: variant.reasoningEffort ? `${variant.id} (${variant.reasoningEffort})` : variant.id,
    });
  }
  return items;
}

/** The variant a newly pinned model starts on. */
export function defaultVariantFor(model: OpencodeModelOption | null): string {
  if (!model) return "";
  if (model.defaultVariant) return model.defaultVariant;
  return "";
}

/** The model a stored id still resolves to, or null when the catalog lost it. */
export function findModel(
  models: OpencodeModelOption[],
  modelId: string
): OpencodeModelOption | null {
  const trimmed = modelId.trim();
  if (!trimmed) return null;
  return models.find((model) => model.id === trimmed) ?? null;
}

/** `thread/start` params that open a task on OpenCode with this model. */
export function opencodeThreadStartParams(input: {
  cwd: string;
  modelId: string;
  variant?: string;
  title?: string;
}): Record<string, unknown> {
  const params: Record<string, unknown> = {
    cwd: input.cwd,
    runtimeProvider: "opencode",
    model: input.modelId,
  };
  if (input.variant) params.effort = input.variant;
  if (input.title) params.title = input.title;
  return params;
}

/** `turn/start` params that keep an OpenCode task on its pinned model. */
export function opencodeTurnStartParams(input: {
  threadId: string;
  modelId: string;
  variant?: string;
}): Record<string, unknown> {
  const params: Record<string, unknown> = { threadId: input.threadId, model: input.modelId };
  if (input.variant) params.effort = input.variant;
  return params;
}

/** Whether a thread row says it runs on OpenCode rather than Codex. */
export function isOpencodeThread(value: unknown): boolean {
  const record = asObject(value);
  if (!record) return false;
  const provider = asTrimmedString(record.runtimeProvider) || asTrimmedString(record.runtime_provider);
  if (provider === "opencode") return true;
  const id = asTrimmedString(record.id);
  return id.startsWith("opencode:");
}
