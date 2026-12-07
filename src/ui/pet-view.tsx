// The Codex pet, drawn from its 8×9 sprite atlas.
//
// The iPhone app paints one 192×208 cell of the 1536×1872 sheet per frame and
// plays the row that matches what the Mac is doing (idle, running, waiting for
// an approval…). nsh's `<Canvas>` can crop that same cell, so the pet keeps the
// original art and timing instead of being re-drawn as an approximation.

import { Canvas, Text, View, effect, reduceMotion, signal } from "nsh";
import type { JSX } from "nsh/types";
import {
  PET_CELL_HEIGHT,
  PET_CELL_WIDTH,
  PET_DEFAULT_POSITION,
  clampPetPoint,
  petFrameIndexAt,
  petFrameRect,
  petPhase,
  petStatusCaption,
  type PetPhaseName,
  type PetStatus,
} from "./pet-atlas";

/** How often the frame clock is consulted; the durations decide the frames. */
const PET_TICK_MS = 40;

export interface PetCanvasProps {
  /** The sprite sheet: a `data:` URL from `pet/list`/`pet/read`. */
  dataUrl: string;
  phase: PetPhaseName;
  /** The app's reduce-motion setting plays every frame six times slower. */
  slowMotion?: boolean;
  /** On-screen width in points; the cell keeps its 192×208 ratio. */
  width?: number;
  status?: PetStatus | null;
}

/**
 * One atlas cell, animated with the original per-frame durations. The clock is
 * a signal so `draw` re-runs; each tick only advances when a frame is due.
 */
export function PetCanvas(props: PetCanvasProps): JSX.Element {
  const width = props.width ?? PET_CELL_WIDTH;
  const height = Math.round((width * PET_CELL_HEIGHT) / PET_CELL_WIDTH);
  const frame = signal(0);

  effect(() => {
    const slow = props.slowMotion === true;
    // Frame 0 is where a fresh clock starts; `startedAt` moves with the phase so
    // switching rows does not start mid-frame.
    let startedAt = Date.now();
    let current = props.phase;
    frame.set(0);
    const timer = setInterval(() => {
      if (props.phase !== current) {
        current = props.phase;
        startedAt = Date.now();
      }
      const next = petFrameIndexAt(petPhase(current), Date.now() - startedAt, slow);
      if (next !== frame()) frame.set(next);
    }, PET_TICK_MS);
    return () => clearInterval(timer);
  });

  const rect = () => petFrameRect(petPhase(props.phase), frame());
  return (
    <Canvas
      class="rounded-(--radius) bg-muted"
      style={{ width, height }}
      draw={(cx) => {
        const cell = rect();
        cx.clearRect(0, 0, width, height);
        cx.drawImage(props.dataUrl, cell.sx, cell.sy, cell.sw, cell.sh, 0, 0, width, height);
      }}
    />
  );
}

export interface PetPaneProps {
  petName: string;
  dataUrl: string;
  phase: PetPhaseName;
  status: PetStatus | null;
  /** Detail under the caption, e.g. the task that is running. */
  detail?: string | null;
}

/** The pet plus the sentence it would say, as the Mac's work stands. */
export function PetPane(props: PetPaneProps): JSX.Element {
  const caption = petStatusCaption(props.status ?? emptyStatus(), props.detail ?? undefined);
  return (
    <View class="gap-2">
      <View class="flex-row items-center gap-3">
        <PetCanvas dataUrl={props.dataUrl} phase={props.phase} slowMotion={reduceMotion()} width={96} />
        <View class="gap-0.5">
          <Text class="text-sm font-medium text-card-foreground">{props.petName}</Text>
          <Text class="text-xs text-muted-foreground">{caption ?? "Resting"}</Text>
        </View>
      </View>
    </View>
  );
}

function emptyStatus(): PetStatus {
  return {
    approvalRequired: false,
    userInputRequired: false,
    running: false,
    failed: false,
    review: false,
  };
}

export { PET_DEFAULT_POSITION, clampPetPoint };
