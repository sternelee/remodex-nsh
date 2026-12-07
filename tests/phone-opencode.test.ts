// OpenCode catalog labels, tier grouping and the params a task pins.

import { expect, test } from "nsh/test";
import {
  OPENCODE_TIER_LABELS,
  decodeOpencodeModels,
  defaultVariantFor,
  findModel,
  isOpencodeThread,
  modelDisplayName,
  modelDisplayNameForId,
  opencodePickerItems,
  opencodeThreadStartParams,
  opencodeTurnStartParams,
  opencodeVariantItems,
  splitModelId,
  tierForModelId,
} from "../src/ui/phone-opencode";

test("model ids split into provider and slug", () => {
  expect(splitModelId("opencode/claude-opus-4-5")).toEqual({ providerId: "opencode", slug: "claude-opus-4-5" });
  expect(splitModelId("bare-model")).toEqual({ providerId: null, slug: "bare-model" });
  expect(tierForModelId("opencode-go/glm-5")).toBe("go");
  expect(tierForModelId("opencode/deepseek-v4-free")).toBe("free");
  expect(tierForModelId("opencode/kimi-k2.5")).toBe("zen");
});

test("catalog names read like product names", () => {
  expect(modelDisplayName("claude-opus-4-5", "zen")).toBe("Claude Opus 4.5");
  expect(modelDisplayName("gpt-5-2-codex", "zen")).toBe("GPT-5.2 Codex");
  expect(modelDisplayName("deepseek-v4-flash-free", "free")).toBe("DeepSeek V4 Flash");
  expect(modelDisplayName("kimi-k2.5", "zen")).toBe("Kimi K2.5");
  expect(modelDisplayName("glm-5 (preview)", "zen")).toBe("GLM 5 (preview)");
  expect(modelDisplayName("20250101-snapshot", "zen")).toBe("20250101 Snapshot");
  expect(modelDisplayNameForId("opencode/minimax-m2-free")).toBe("MiniMax M2");
  expect(modelDisplayNameForId("opencode/xai-grok")).toBe("xAI Grok");
});

test("the bridge's items list decodes with tiers and variants", () => {
  const models = decodeOpencodeModels({
    items: [
      {
        id: "opencode-go/glm-5",
        name: "glm-5",
        providerID: "opencode-go",
        providerName: "OpenCode Go",
        tier: "go",
        variants: [{ id: "high", reasoningEffort: "high" }, { id: "low" }],
        defaultVariant: "high",
      },
      { id: "opencode/claude-opus-4-5", name: "claude-opus-4-5", tier: "zen" },
      { id: "opencode/deepseek-v4-free", name: "deepseek-v4-flash-free", tier: "free" },
    ],
  });
  expect(models.map((model) => model.tier)).toEqual(["zen", "go", "free"]);
  const go = models[1];
  expect(go.providerName).toBe("OpenCode Go");
  expect(go.variants.map((variant) => variant.id)).toEqual(["high", "low"]);
  expect(go.defaultVariant).toBe("high");
  expect(go.variants[1].reasoningEffort).toBe(null);
  expect(opencodePickerItems(models)[0].title).toBe("Claude Opus 4.5 · OpenCode Zen");
});

test("a raw provider catalog is accepted and filtered to OpenCode providers", () => {
  const models = decodeOpencodeModels({
    providers: [
      {
        id: "opencode",
        name: "OpenCode Zen",
        models: {
          "claude-opus-4-5": { name: "claude-opus-4-5" },
          "cheap-free": { cost: { input: 0, output: 0 } },
          "paid": { cost: { input: 3, output: 15 } },
        },
      },
      { id: "anthropic", models: { opus: { name: "opus" } } },
    ],
  });
  // Zen models first, then Go, then the free tier; each sorted by label.
  expect(models.map((model) => model.id)).toEqual([
    "opencode/claude-opus-4-5",
    "opencode/paid",
    "opencode/cheap-free",
  ]);
  expect(models[2].tier).toBe("free");
  expect(models[0].tier).toBe("zen");
  // Another provider's models never reach the phone.
  expect(models.some((model) => model.id.startsWith("anthropic/"))).toBe(false);
});

test("variant rows offer Default plus the model's wire ids", () => {
  const [model] = decodeOpencodeModels({
    items: [{ id: "opencode/go-model", variants: [{ id: "deep", reasoningEffort: "high" }] }],
  });
  const items = opencodeVariantItems(model);
  expect(items.map((item) => item.value)).toEqual(["", "deep"]);
  expect(items[1].title).toBe("deep (high)");
  expect(defaultVariantFor(model)).toBe("");
  expect(opencodeVariantItems(null).length).toBe(1);
  expect(findModel([model], "opencode/go-model")?.id).toBe("opencode/go-model");
  expect(findModel([model], "  ")).toBe(null);
});

test("task params pin the runtime, model and variant", () => {
  expect(opencodeThreadStartParams({ cwd: "/repo", modelId: "opencode/kimi-k2.5", variant: "high", title: "Fix it" })).toEqual({
    cwd: "/repo",
    runtimeProvider: "opencode",
    model: "opencode/kimi-k2.5",
    effort: "high",
    title: "Fix it",
  });
  expect(opencodeThreadStartParams({ cwd: "/repo", modelId: "opencode/kimi-k2.5" })).toEqual({
    cwd: "/repo",
    runtimeProvider: "opencode",
    model: "opencode/kimi-k2.5",
  });
  expect(opencodeTurnStartParams({ threadId: "opencode:ses_1", modelId: "opencode/kimi-k2.5", variant: "low" })).toEqual({
    threadId: "opencode:ses_1",
    model: "opencode/kimi-k2.5",
    effort: "low",
  });
});

test("a thread row says whether it runs on OpenCode", () => {
  expect(isOpencodeThread({ id: "opencode:ses_1" })).toBe(true);
  expect(isOpencodeThread({ id: "thread-1", runtimeProvider: "opencode" })).toBe(true);
  expect(isOpencodeThread({ id: "thread-1" })).toBe(false);
  expect(isOpencodeThread(null)).toBe(false);
  expect(OPENCODE_TIER_LABELS.free).toBe("Free");
});
