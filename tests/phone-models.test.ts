// The runtime picker must reflect what this Mac actually offers: a model the
// catalog does not list can never be sent, and Fast or an unsupported effort
// would be rejected by Codex. These tests pin the parser against the spellings
// `model/list` has shipped and the reconciliation the composer relies on.

import { expect, test } from "nsh/test";
import {
  defaultModelId,
  effortChoices,
  fastModeAvailable,
  modelOptionFrom,
  normalizeModelList,
  pickModelSelection,
  reconcileEffort,
  STATIC_FAST_MODE_MODELS,
  supportsPlanCollaborationMode,
  normalizeCollaborationModeName,
} from "../src/ui/phone-models";

test("model/list rows parse from every spelling the bridge has sent", () => {
  const modern = modelOptionFrom({
    id: "gpt-5.4",
    model: "gpt-5.4",
    display_name: "GPT-5.4",
    description: "Balanced",
    is_default: true,
    service_tiers: ["fast"],
    supported_reasoning_efforts: [
      { reasoning_effort: "low" },
      { reasoning_effort: "high", description: "Slow and thorough" },
      "medium",
    ],
    default_reasoning_effort: "medium",
  });
  expect(modern).toEqual({
    id: "gpt-5.4",
    model: "gpt-5.4",
    displayName: "GPT-5.4",
    description: "Balanced",
    isDefault: true,
    supportsFastMode: true,
    supportedEfforts: ["low", "high", "medium"],
    defaultEffort: "medium",
  });

  // A row that only names a slug still identifies a model.
  expect(modelOptionFrom({ slug: "codex-mini", supportsFastMode: true })).toMatchObject({
    id: "codex-mini",
    model: "codex-mini",
    displayName: "codex-mini",
    supportsFastMode: true,
  });
  // An explicit empty catalog is authoritative for models the static table lists.
  expect(modelOptionFrom({ model: "gpt-5.4", service_tiers: [] })?.supportsFastMode).toBe(false);
  // Without any speed metadata, the static capability table decides.
  expect(STATIC_FAST_MODE_MODELS.includes("gpt-5.4")).toBe(true);
  expect(STATIC_FAST_MODE_MODELS.map((id) => id.toLowerCase()).includes("gpt-5.4")).toBe(true);
  expect(modelOptionFrom({ model: "gpt-5.4" })?.supportsFastMode).toBe(true);
  expect(modelOptionFrom({ model: "gpt-4o" })?.supportsFastMode).toBe(false);
  expect(modelOptionFrom({ model: "" })).toBe(null);
  expect(modelOptionFrom("gpt-5.4")).toBe(null);
});

test("the catalog reads items, data or models and keeps the first of a duplicate", () => {
  const items = normalizeModelList({
    result: { items: [{ id: "a", model: "a" }, { id: "b", model: "b" }] },
  });
  expect(items.map((model) => model.id)).toEqual(["a", "b"]);
  expect(normalizeModelList({ data: [{ model: "c" }] }).map((model) => model.id)).toEqual(["c"]);
  expect(normalizeModelList({ models: [{ model: "d" }, { model: "d" }] }).map((model) => model.id))
    .toEqual(["d"]);
  expect(normalizeModelList({ items: [] })).toEqual([]);
  expect(normalizeModelList(null)).toEqual([]);
});

test("selection keeps the task's model when the Mac still offers it", () => {
  const models = normalizeModelList({
    items: [
      { id: "gpt-5.4", model: "gpt-5.4" },
      { id: "gpt-5.1-codex", model: "gpt-5.1-codex", isDefault: true },
    ],
  });
  expect(defaultModelId(models)).toBe("gpt-5.1-codex");
  expect(pickModelSelection(models, "gpt-5.4")).toBe("gpt-5.4");
  // A model the Mac no longer lists falls back to the catalog default, so the
  // phone never sends a model this account cannot use.
  expect(pickModelSelection(models, "gpt-3")).toBe("gpt-5.1-codex");
  expect(pickModelSelection(models, "")).toBe("gpt-5.1-codex");
  expect(pickModelSelection([], "gpt-5.4")).toBe("gpt-5.4");
});

test("Fast is offered only for a model that can take it", () => {
  const models = normalizeModelList({
    items: [
      { id: "fast-model", model: "fast-model", service_tiers: ["fast"] },
      { id: "plain-model", model: "plain-model", service_tiers: [] },
    ],
  });
  expect(fastModeAvailable(models, "fast-model")).toBe(true);
  expect(fastModeAvailable(models, "plain-model")).toBe(false);
  // An unknown model is not offered Fast, because the catalog is authoritative.
  expect(fastModeAvailable(models, "gone")).toBe(false);
});

test("effort choices follow the model and a stale value falls back to its default", () => {
  const models = normalizeModelList({
    items: [
      {
        id: "m",
        model: "m",
        supported_reasoning_efforts: ["low", "high"],
        default_reasoning_effort: "high",
      },
      { id: "bare", model: "bare" },
    ],
  });
  expect(effortChoices(models, "m")).toEqual(["low", "high"]);
  // A model that lists none keeps the standard three, like the iPhone app.
  expect(effortChoices(models, "bare")).toEqual(["low", "medium", "high"]);

  expect(reconcileEffort(models, "m", "low")).toBe("low");
  // "medium" is not offered for this model, so its own default takes over.
  expect(reconcileEffort(models, "m", "medium")).toBe("high");
  expect(reconcileEffort(models, "m", "")).toBe("high");
  expect(reconcileEffort(models, "bare", "")).toBe("");
});

test("plan mode is detected in every collaborationMode/list shape", () => {
  // Bare array with the mode spelled as `mode`.
  expect(supportsPlanCollaborationMode([{ mode: "default" }, { mode: "plan" }])).toBe(true);
  // Enveloped under `result` with `name`.
  expect(supportsPlanCollaborationMode({ result: { modes: [{ name: "Plan" }] } })).toBe(true);
  // app-server style `data` array with `id`.
  expect(supportsPlanCollaborationMode({ data: [{ id: "plan-mode" }] })).toBe(true);
  // Bare strings.
  expect(supportsPlanCollaborationMode(["default", "plan"])).toBe(true);
  // Runtimes without plan support.
  expect(supportsPlanCollaborationMode({ data: [{ id: "default" }] })).toBe(false);
  expect(supportsPlanCollaborationMode({})).toBe(false);
  expect(supportsPlanCollaborationMode(null)).toBe(false);
  expect(normalizeCollaborationModeName(" Collaboration_Mode_Plan ")).toBe("plan");
});
