// Codex pet sprite atlases.
//
// A pet package ships one 1536×1872 atlas: nine rows of eight 192×208 cells,
// one row per animation phase. The bridge hands the sheet over as a data URL
// (`pet/read`), and this module says which cell to draw for a given phase and
// elapsed time, plus where the pet may sit on screen.

import { asArray, asNumber, asObject, asTrimmedString } from "../core/json";

/** One cell of the atlas. */
export const PET_CELL_WIDTH = 192;
export const PET_CELL_HEIGHT = 208;
/** The atlas holds eight cells per row. */
export const PET_ATLAS_COLUMNS = 8;
/** 8 × 192. */
export const PET_ATLAS_WIDTH = 1_536;
/** 9 × 208. */
export const PET_ATLAS_HEIGHT = 1_872;
/** Frames advance six times slower when the user asks for less motion. */
export const PET_SLOW_MOTION_FACTOR = 6;

export type PetPhaseName =
  | "idle"
  | "running-right"
  | "running-left"
  | "waving"
  | "jumping"
  | "failed"
  | "waiting"
  | "running"
  | "review";

export interface PetPhaseDefinition {
  id: PetPhaseName;
  /** Row in the atlas, 0-based. */
  rowIndex: number;
  frameCount: number;
  /** How long each frame stays up, in milliseconds. */
  frameDurationsMs: number[];
}

/** Every phase, in atlas row order. Durations match the desktop app. */
export const PET_PHASES: PetPhaseDefinition[] = [
  { id: "idle", rowIndex: 0, frameCount: 6, frameDurationsMs: [280, 110, 110, 140, 140, 320] },
  {
    id: "running-right",
    rowIndex: 1,
    frameCount: 8,
    frameDurationsMs: [120, 120, 120, 120, 120, 120, 120, 220],
  },
  {
    id: "running-left",
    rowIndex: 2,
    frameCount: 8,
    frameDurationsMs: [120, 120, 120, 120, 120, 120, 120, 220],
  },
  { id: "waving", rowIndex: 3, frameCount: 4, frameDurationsMs: [140, 140, 140, 280] },
  { id: "jumping", rowIndex: 4, frameCount: 5, frameDurationsMs: [140, 140, 140, 140, 280] },
  {
    id: "failed",
    rowIndex: 5,
    frameCount: 8,
    frameDurationsMs: [140, 140, 140, 140, 140, 140, 140, 240],
  },
  { id: "waiting", rowIndex: 6, frameCount: 6, frameDurationsMs: [150, 150, 150, 150, 150, 260] },
  {
    id: "running",
    rowIndex: 7,
    frameCount: 6,
    frameDurationsMs: [120, 120, 120, 120, 120, 220],
  },
  { id: "review", rowIndex: 8, frameCount: 6, frameDurationsMs: [150, 150, 150, 150, 150, 280] },
];

const PHASE_BY_ID = new Map<PetPhaseName, PetPhaseDefinition>(
  PET_PHASES.map((phase) => [phase.id, phase])
);

export function petPhase(id: string): PetPhaseDefinition {
  return PHASE_BY_ID.get(id as PetPhaseName) ?? PHASE_BY_ID.get("idle")!;
}

/** The durations a phase actually plays at, honouring the slow-motion setting. */
export function petPhaseDurations(phase: PetPhaseDefinition, slowMotion = false): number[] {
  return slowMotion
    ? phase.frameDurationsMs.map((duration) => duration * PET_SLOW_MOTION_FACTOR)
    : phase.frameDurationsMs.slice();
}

/**
 * The frame showing at `elapsedMs`, looping. A clock before the first frame (or
 * a phase with no durations) draws frame 0.
 */
export function petFrameIndexAt(
  phase: PetPhaseDefinition,
  elapsedMs: number,
  slowMotion = false
): number {
  const durations = petPhaseDurations(phase, slowMotion);
  const total = durations.reduce((sum, duration) => sum + duration, 0);
  if (!(total > 0) || !Number.isFinite(elapsedMs)) return 0;
  let clock = elapsedMs % total;
  if (clock < 0) clock += total;
  for (let index = 0; index < durations.length; index += 1) {
    if (clock < durations[index]) return index;
    clock -= durations[index];
  }
  return Math.max(0, durations.length - 1);
}

/** Where one frame sits in the atlas, for `drawImage`'s nine-argument form. */
export function petFrameRect(
  phase: PetPhaseDefinition,
  frameIndex: number
): { sx: number; sy: number; sw: number; sh: number } {
  const normalized =
    phase.frameCount > 0 ? ((frameIndex % phase.frameCount) + phase.frameCount) % phase.frameCount : 0;
  return {
    sx: normalized * PET_CELL_WIDTH,
    sy: phase.rowIndex * PET_CELL_HEIGHT,
    sw: PET_CELL_WIDTH,
    sh: PET_CELL_HEIGHT,
  };
}

/** How long the frame on screen lasts; the delay before the next redraw. */
export function petFrameDuration(
  phase: PetPhaseDefinition,
  frameIndex: number,
  slowMotion = false
): number {
  const durations = petPhaseDurations(phase, slowMotion);
  if (!durations.length) return 0;
  return durations[Math.max(0, Math.min(frameIndex, durations.length - 1))];
}

/** What the phone knows about a task, reduced to the phase a pet should play. */
export interface PetStatus {
  approvalRequired: boolean;
  userInputRequired: boolean;
  running: boolean;
  failed: boolean;
  /** Work finished and has not been looked at yet. */
  review: boolean;
}

/** One activity row, as much as a pet needs to know about it. */
export interface PetActivityRow {
  runtime: string;
  approvalRequired: boolean;
  userInputRequired: boolean;
  lastOutcome: string;
}

/**
 * The pet's status for a set of tasks: anything needing attention wins, then
 * anything running, then the newest outcome.
 */
export function petStatusFromActivity(rows: PetActivityRow[]): PetStatus {
  return {
    approvalRequired: rows.some((row) => row.approvalRequired),
    userInputRequired: rows.some((row) => row.userInputRequired),
    running: rows.some((row) => row.runtime === "active"),
    failed: rows.some((row) => row.lastOutcome === "failed" || row.runtime === "systemError"),
    review: rows.some((row) => row.lastOutcome === "completed"),
  };
}

/**
 * The phase for a status. Attention beats work, work beats the outcome, and an
 * idle pet has nothing to say.
 */
export function petPhaseForStatus(status: PetStatus): PetPhaseName {
  if (status.approvalRequired || status.userInputRequired) return "waiting";
  if (status.running) return "running";
  if (status.failed) return "failed";
  if (status.review) return "review";
  return "idle";
}

/** The one-line caption the overlay shows under a pet, or null when idle. */
export function petStatusCaption(status: PetStatus, detail?: string): string | null {
  const text = (detail ?? "").trim();
  if (status.approvalRequired) return "Approval needed";
  if (status.userInputRequired) return text || "Waiting for you";
  if (status.running) return text || "Working";
  if (status.failed) return text || "Needs a look";
  if (status.review) return text || "Done";
  return null;
}

export interface PetPosition {
  normalizedX: number;
  normalizedY: number;
}

/** Bottom-right, where the desktop app parks it. */
export const PET_DEFAULT_POSITION: PetPosition = { normalizedX: 0.82, normalizedY: 0.72 };

export interface PetLayoutInput {
  containerWidth: number;
  containerHeight: number;
  petWidth: number;
  petHeight: number;
  /** Space the sidebar takes on the left. */
  leftExclusionWidth?: number;
  /** Space the composer takes at the bottom. */
  bottomExclusionHeight?: number;
}

/**
 * A pet point kept inside the surface: never under the sidebar or the composer,
 * and never closer than half a pet (or 12 points) to an edge.
 */
export function clampPetPoint(
  point: { x: number; y: number },
  layout: PetLayoutInput
): { x: number; y: number } {
  if (!(layout.containerWidth > 0) || !(layout.containerHeight > 0)) return { x: 0, y: 0 };
  const horizontalMargin = Math.max(12, layout.petWidth / 2);
  const verticalMargin = Math.max(12, layout.petHeight / 2);
  const minX = Math.min(
    layout.containerWidth - horizontalMargin,
    (layout.leftExclusionWidth ?? 0) + horizontalMargin
  );
  const maxX = Math.max(minX, layout.containerWidth - horizontalMargin);
  const minY = verticalMargin;
  const maxY = Math.max(
    minY,
    layout.containerHeight - (layout.bottomExclusionHeight ?? 0) - verticalMargin
  );
  return {
    x: Math.min(Math.max(point.x, minX), maxX),
    y: Math.min(Math.max(point.y, minY), maxY),
  };
}

/** The point a stored normalized position maps to. */
export function petPoint(
  position: PetPosition,
  layout: PetLayoutInput
): { x: number; y: number } {
  return clampPetPoint(
    {
      x: layout.containerWidth * position.normalizedX,
      y: layout.containerHeight * position.normalizedY,
    },
    layout
  );
}

/** The normalized position that stores a dragged point. */
export function petNormalizedPosition(
  point: { x: number; y: number },
  layout: PetLayoutInput
): PetPosition {
  const clamped = clampPetPoint(point, layout);
  if (!(layout.containerWidth > 0) || !(layout.containerHeight > 0)) {
    return { ...PET_DEFAULT_POSITION };
  }
  return {
    normalizedX: clamped.x / layout.containerWidth,
    normalizedY: clamped.y / layout.containerHeight,
  };
}

/** A pet the Mac's catalog offered, in the shape the phone needs. */
export interface PetCatalogEntry {
  id: string;
  folderName: string;
  displayName: string;
  description: string;
  spritesheetDataUrl: string | null;
  spritesheetMimeType: string | null;
  spritesheetByteLength: number | null;
}

/** `pet/list` / `pet/read` results, keeping only entries a sprite sheet can draw. */
export function decodePets(value: unknown): PetCatalogEntry[] {
  const record = asObject(value);
  if (!record) return [];
  const listed = asArray(record.avatars);
  const raw = listed.length > 0 ? listed : asArray(record.pets);
  const pets: PetCatalogEntry[] = [];
  for (const entry of raw) {
    const pet = decodePet(entry);
    if (pet) pets.push(pet);
  }
  return pets;
}

/** One entry of that list. */
export function decodePet(value: unknown): PetCatalogEntry | null {
  const record = asObject(value);
  if (!record) return null;
  const id = asTrimmedString(record.id);
  const displayName = asTrimmedString(record.displayName) || asTrimmedString(record.name);
  if (!id || !displayName) return null;
  const dataUrl = asTrimmedString(record.spritesheetDataUrl) || asTrimmedString(record.spritesheet_data_url);
  return {
    id,
    folderName: asTrimmedString(record.folderName) || id,
    displayName,
    description: asTrimmedString(record.description),
    spritesheetDataUrl: dataUrl && dataUrl.startsWith("data:") ? dataUrl : null,
    spritesheetMimeType: asTrimmedString(record.spritesheetMimeType) || null,
    spritesheetByteLength: asNumber(record.spritesheetByteLength) ?? null,
  };
}

/** Whether `pet/read` may answer without the sheet, so the picker still lists it. */
export function petNeedsSpritesheet(entry: PetCatalogEntry): boolean {
  return entry.spritesheetDataUrl === null;
}

/** The name shown when the catalog is empty or a pick went stale. */
export function petLabel(entry: PetCatalogEntry | null): string {
  return entry ? entry.displayName : "No pet selected";
}
