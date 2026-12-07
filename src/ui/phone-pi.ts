// Pi on the phone: the model picker rows, the start parameters and the thread
// id test the Tasks list needs.
//
// The bridge answers `remodex/pi/models` with `{models: [...]}` straight from
// Pi's `get_available_models`, each row carrying `provider` and `id`. The wire
// id stays `pi/<provider>/<modelId>` so a `turn/start` on a Pi thread names the
// provider Pi's `set_model` needs.
import { asArray, asObject, asNumber, asTrimmedString, type JsonValue } from "../core/json";

export type PiTier = "reasoning" | "standard";

export interface PiModelOption {
  /** `pi/<provider>/<modelId>`, exactly what the bridge expects back. */
  id: string;
  name: string;
  provider: string;
  modelId: string;
  tier: PiTier;
  contextWindow: number | null;
}

/** The effort names Pi accepts for `set_thinking_level`. */
export const PI_EFFORT_ITEMS: Array<{ value: string; title: string }> = [
  { value: "", title: "default" },
  { value: "off", title: "off" },
  { value: "low", title: "low" },
  { value: "medium", title: "medium" },
  { value: "high", title: "high" },
  { value: "max", title: "max" },
];

export function isPiThread(threadId: unknown): boolean {
  const text = asTrimmedString(threadId);
  return Boolean(text && text.startsWith("pi:"));
}

/** `pi/<provider>/<modelId>`; anything else has no Pi provider. */
export function splitPiModelId(modelId: string): { provider: string | null; modelId: string | null } {
  const text = modelId.trim();
  if (!text.startsWith("pi/")) return { provider: null, modelId: null };
  const rest = text.slice(3);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return { provider: null, modelId: null };
  return { provider: rest.slice(0, slash), modelId: rest.slice(slash + 1) };
}

/**
 * Reads the bridge's `{models: [...]}` answer, or rows the bridge passed
 * through from Pi unchanged.
 */
export function decodePiModels(value: JsonValue | undefined): PiModelOption[] {
  const record = asObject(value) ?? {};
  const rows = asArray(record.models) ?? asArray(value) ?? [];
  const models = new Map<string, PiModelOption>();
  for (const entry of rows) {
    const row = asObject(entry);
    if (!row) continue;
    const raw = asTrimmedString(row.id);
    const declared = asTrimmedString(row.modelId);
    let provider = asTrimmedString(row.provider);
    let modelId = declared || raw;
    if (raw.startsWith("pi/")) {
      const split = splitPiModelId(raw);
      if (split.provider) provider = provider || split.provider;
      modelId = declared || split.modelId || "";
    }
    if (!provider || !modelId) continue;
    models.set(`pi/${provider}/${modelId}`, {
      id: `pi/${provider}/${modelId}`,
      name: asTrimmedString(row.name) || modelId,
      provider,
      modelId,
      tier: row.reasoning === true ? "reasoning" : "standard",
      contextWindow: asNumber(row.contextWindow),
    });
  }
  return [...models.values()].sort(
    (left, right) => left.provider.localeCompare(right.provider) || left.name.localeCompare(right.name)
  );
}

/** Picker rows grouped by provider. */
export function piPickerItems(models: PiModelOption[]): Array<{ value: string; title: string }> {
  return models.map((model) => ({
    value: model.id,
    title: `${model.provider} · ${model.name}${model.tier === "reasoning" ? " · thinking" : ""}`,
  }));
}

export function piModelLabel(model: PiModelOption | null): string {
  if (!model) return "";
  const window = model.contextWindow ? `${Math.round(model.contextWindow / 1000)}k` : "";
  return [model.provider, model.name, window].filter(Boolean).join(" · ");
}

/** `thread/start` for a Pi task; the bridge keys off `runtimeProvider`. */
export function piThreadStartParams(input: {
  cwd: string;
  modelId: string;
  effort?: string;
  title?: string;
}): Record<string, JsonValue> {
  const modelId = input.modelId.trim();
  const params: Record<string, JsonValue> = {
    cwd: input.cwd.trim(),
    runtimeProvider: "pi",
  };
  if (modelId) params.model = modelId;
  if (input.effort && input.effort.trim()) params.effort = input.effort.trim();
  if (input.title && input.title.trim()) params.title = input.title.trim();
  return params;
}
