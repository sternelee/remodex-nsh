// Pet sprite atlases, phases, layout and the catalog the Mac reports.

import { expect, test } from "nsh/test";
import {
  PET_ATLAS_COLUMNS,
  PET_ATLAS_HEIGHT,
  PET_ATLAS_WIDTH,
  PET_CELL_HEIGHT,
  PET_CELL_WIDTH,
  PET_DEFAULT_POSITION,
  PET_PHASES,
  clampPetPoint,
  decodePet,
  decodePets,
  petFrameDuration,
  petFrameIndexAt,
  petFrameRect,
  petLabel,
  petNormalizedPosition,
  petPhase,
  petPhaseDurations,
  petPhaseForStatus,
  petPoint,
  petStatusCaption,
} from "../src/ui/pet-atlas";

test("the atlas has nine rows of eight cells at the desktop app's size", () => {
  expect(PET_PHASES.length).toBe(9);
  expect(PET_ATLAS_WIDTH).toBe(PET_CELL_WIDTH * PET_ATLAS_COLUMNS);
  expect(PET_ATLAS_HEIGHT).toBe(PET_CELL_HEIGHT * PET_PHASES.length);
  expect(PET_PHASES.map((phase) => phase.rowIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  expect(PET_PHASES.map((phase) => phase.id)).toEqual([
    "idle",
    "running-right",
    "running-left",
    "waving",
    "jumping",
    "failed",
    "waiting",
    "running",
    "review",
  ]);
  // Every phase declares exactly as many durations as frames.
  for (const phase of PET_PHASES) {
    expect(phase.frameDurationsMs.length).toBe(phase.frameCount);
  }
});

test("an unknown phase falls back to idle", () => {
  expect(petPhase("review").rowIndex).toBe(8);
  expect(petPhase("nonsense").id).toBe("idle");
});

test("frames advance through their durations and loop", () => {
  const idle = petPhase("idle");
  // durations 280, 110, 110, 140, 140, 320 -> total 1100
  expect(petFrameIndexAt(idle, 0)).toBe(0);
  expect(petFrameIndexAt(idle, 279)).toBe(0);
  expect(petFrameIndexAt(idle, 280)).toBe(1);
  expect(petFrameIndexAt(idle, 279 + 111)).toBe(2);
  expect(petFrameIndexAt(idle, 1100)).toBe(0);
  expect(petFrameIndexAt(idle, 1100 + 280)).toBe(1);
  // A clock before zero still lands inside the loop.
  expect(petFrameIndexAt(idle, -1)).toBe(5);
});

test("less motion plays every frame six times slower", () => {
  const waving = petPhase("waving");
  expect(petPhaseDurations(waving, true)).toEqual([840, 840, 840, 1680]);
  expect(petFrameIndexAt(waving, 200)).toBe(1);
  expect(petFrameIndexAt(waving, 200, true)).toBe(0);
  expect(petFrameDuration(waving, 3, true)).toBe(1_680);
});

test("a frame's atlas rect is its cell", () => {
  const review = petPhase("review");
  expect(petFrameRect(review, 0)).toEqual({ sx: 0, sy: 1_664, sw: 192, sh: 208 });
  expect(petFrameRect(review, 3)).toEqual({ sx: 576, sy: 1_664, sw: 192, sh: 208 });
  // Wraps rather than drawing outside the sheet.
  expect(petFrameRect(review, 7).sx).toBe(PET_CELL_WIDTH * 1);
  expect(petFrameRect(review, -1).sx).toBe(PET_CELL_WIDTH * 5);
});

test("attention beats work, which beats the outcome", () => {
  expect(petPhaseForStatus({ approvalRequired: true, userInputRequired: false, running: true, failed: true, review: false })).toBe("waiting");
  expect(petPhaseForStatus({ approvalRequired: false, userInputRequired: false, running: true, failed: false, review: false })).toBe("running");
  expect(petPhaseForStatus({ approvalRequired: false, userInputRequired: false, running: false, failed: true, review: false })).toBe("failed");
  expect(petPhaseForStatus({ approvalRequired: false, userInputRequired: false, running: false, failed: false, review: true })).toBe("review");
  expect(petPhaseForStatus({ approvalRequired: false, userInputRequired: false, running: false, failed: false, review: false })).toBe("idle");
});

test("captions name the state and fall back to the given detail", () => {
  const idle = { approvalRequired: false, userInputRequired: false, running: false, failed: false, review: false };
  expect(petStatusCaption(idle)).toBe(null);
  expect(petStatusCaption({ ...idle, running: true })).toBe("Working");
  expect(petStatusCaption({ ...idle, running: true }, "Running command")).toBe("Running command");
  expect(petStatusCaption({ ...idle, approvalRequired: true })).toBe("Approval needed");
  expect(petStatusCaption({ ...idle, userInputRequired: true })).toBe("Waiting for you");
});

test("the pet stays clear of the sidebar, the composer and the edges", () => {
  const layout = {
    containerWidth: 400,
    containerHeight: 800,
    petWidth: 96,
    petHeight: 104,
    leftExclusionWidth: 260,
    bottomExclusionHeight: 120,
  };
  // The stored default would sit under the sidebar, so it is pushed right.
  const parked = petPoint(PET_DEFAULT_POSITION, layout);
  expect(parked.x).toBeGreaterThanOrEqual(260 + 48);
  expect(parked.x).toBeLessThanOrEqual(400 - 48);
  expect(parked.y).toBeLessThanOrEqual(800 - 120 - 52);
  // Dragging past an edge clamps instead of leaving the surface.
  expect(clampPetPoint({ x: -50, y: -50 }, layout)).toEqual({ x: 308, y: 52 });
  expect(clampPetPoint({ x: 900, y: 9_000 }, layout)).toEqual({ x: 352, y: 628 });
  // A zero-sized surface has nowhere to draw.
  expect(clampPetPoint({ x: 10, y: 10 }, { ...layout, containerWidth: 0 })).toEqual({ x: 0, y: 0 });
});

test("a dragged point round-trips through its normalized position", () => {
  const layout = {
    containerWidth: 800,
    containerHeight: 600,
    petWidth: 96,
    petHeight: 104,
  };
  const position = petNormalizedPosition({ x: 400, y: 300 }, layout);
  expect(petPoint(position, layout)).toEqual({ x: 400, y: 300 });
  // Degenerate surfaces report the default instead of dividing by zero.
  expect(petNormalizedPosition({ x: 5, y: 5 }, { ...layout, containerWidth: 0 })).toEqual(PET_DEFAULT_POSITION);
});

test("pet/list entries keep only drawable sprite sheets", () => {
  const pets = decodePets({
    avatars: [
      {
        id: "custom:atlas",
        folderName: "atlas",
        displayName: "Atlas",
        description: "A custom Codex pet.",
        spritesheetDataUrl: "data:image/webp;base64,AAAA",
        spritesheetMimeType: "image/webp",
        spritesheetByteLength: 12_288,
      },
      { id: "", displayName: "Nameless" },
      { id: "custom:meta", displayName: "Meta only" },
    ],
    pets: [{ id: "custom:other", displayName: "Other" }],
  });
  expect(pets.length).toBe(2);
  expect(pets[0].displayName).toBe("Atlas");
  expect(pets[0].spritesheetMimeType).toBe("image/webp");
  expect(pets[0].spritesheetByteLength).toBe(12_288);
  // Metadata-only rows still list; they simply cannot draw yet.
  expect(pets[1].spritesheetDataUrl).toBe(null);
  // A non-data URL is not a sprite sheet.
  expect(decodePet({ id: "custom:x", displayName: "X", spritesheetDataUrl: "https://example.com/x.png" })?.spritesheetDataUrl).toBe(null);
  expect(petLabel(pets[0])).toBe("Atlas");
  expect(petLabel(null)).toBe("No pet selected");
});

test("a dragged point stores as a normalized position and comes back", () => {
  const layout = {
    containerWidth: 400,
    containerHeight: 800,
    petWidth: 64,
    petHeight: 69,
    bottomExclusionHeight: 96,
  };
  const stored = petNormalizedPosition({ x: 200, y: 400 }, layout);
  expect(Math.round(stored.normalizedX * 1_000)).toBe(500);
  expect(Math.round(stored.normalizedY * 1_000)).toBe(500);
  expect(petPoint(stored, layout)).toEqual({ x: 200, y: 400 });
});

test("a drag past the edge stores the clamped spot, not the raw one", () => {
  const layout = {
    containerWidth: 400,
    containerHeight: 800,
    petWidth: 64,
    petHeight: 69,
    bottomExclusionHeight: 96,
  };
  const stored = petNormalizedPosition({ x: 5, y: 5 }, layout);
  // 32 points in (half a pet), and 34.5 down (half its height).
  expect(Math.round(stored.normalizedX * 1_000)).toBe(80);
  expect(Math.round(stored.normalizedY * 1_000)).toBe(43);
  expect(petPoint(stored, layout)).toEqual({ x: 32, y: 34.5 });
});

test("a zero-sized container falls back to the default spot", () => {
  const stored = petNormalizedPosition({ x: 10, y: 10 }, {
    containerWidth: 0,
    containerHeight: 0,
    petWidth: 64,
    petHeight: 69,
  });
  expect(stored).toEqual(PET_DEFAULT_POSITION);
});
