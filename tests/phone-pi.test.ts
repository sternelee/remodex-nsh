// The Pi picker's model rows and the params a Pi task pins.
import { expect, test } from "nsh/test";
import {
  PI_EFFORT_ITEMS,
  decodePiModels,
  isPiThread,
  piModelLabel,
  piPickerItems,
  piThreadStartParams,
  splitPiModelId,
} from "../src/ui/phone-pi";

test("pi model ids split into provider and model", () => {
  expect(splitPiModelId("pi/anthropic/claude-sonnet-4-5")).toEqual({
    provider: "anthropic",
    modelId: "claude-sonnet-4-5",
  });
  expect(splitPiModelId("pi/openai/gpt-5.1-codex")).toEqual({ provider: "openai", modelId: "gpt-5.1-codex" });
  expect(splitPiModelId("claude-sonnet-4-5")).toEqual({ provider: null, modelId: null });
  expect(isPiThread("pi:abc")).toBe(true);
  expect(isPiThread("thread-1")).toBe(false);
});

test("the catalog keeps provider, window and reasoning flag", () => {
  const models = decodePiModels({
    models: [
      { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200000 },
      { provider: "openai", id: "gpt-5.1-codex" },
    ],
  });
  expect(models.map((model) => model.id)).toEqual(["pi/anthropic/claude-sonnet-4-5", "pi/openai/gpt-5.1-codex"]);
  expect(models[0]).toMatchObject({ provider: "anthropic", tier: "reasoning", contextWindow: 200000 });
  expect(models[1]).toMatchObject({ name: "gpt-5.1-codex", tier: "standard", contextWindow: null });
  const items = piPickerItems(models);
  expect(items[0].value).toBe("pi/anthropic/claude-sonnet-4-5");
  expect(items[0].title).toContain("Claude Sonnet 4.5");
  expect(piModelLabel(models[0])).toBe("anthropic · Claude Sonnet 4.5 · 200k");
});

test("a Pi task pins the runtime provider and the picked model", () => {
  expect(
    piThreadStartParams({ cwd: "/repo", modelId: "pi/anthropic/claude-sonnet-4-5", effort: "high", title: "Fix" })
  ).toEqual({
    cwd: "/repo",
    runtimeProvider: "pi",
    model: "pi/anthropic/claude-sonnet-4-5",
    effort: "high",
    title: "Fix",
  });
  expect(piThreadStartParams({ cwd: "/repo", modelId: "" })).toEqual({
    cwd: "/repo",
    runtimeProvider: "pi",
  });
  expect(PI_EFFORT_ITEMS.map((item) => item.value)).toEqual(["", "off", "low", "medium", "high", "max"]);
});
