// The Codex pet, drawn from its 8×9 sprite atlas.
//
// The iPhone app paints one 192×208 cell of the 1536×1872 sheet per frame and
// plays the row that matches what the Mac is doing (idle, running, waiting for
// an approval…). nsh's `<Canvas>` can crop that same cell, so the pet keeps the
// original art and timing instead of being re-drawn as an approximation.

import { Canvas, PanResponder, Text, View, effect, reduceMotion, safeArea, signal, windowSize } from "nsh";
import type { JSX } from "nsh/types";
import {
  PET_CELL_HEIGHT,
  PET_CELL_WIDTH,
  PET_DEFAULT_POSITION,
  clampPetPoint,
  petFrameIndexAt,
  petFrameRect,
  petNormalizedPosition,
  petPhase,
  petPoint,
  petStatusCaption,
  type PetLayoutInput,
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

export interface PetCompanionProps {
  dataUrl: string;
  petName: string;
  phase: PetPhaseName;
  status: PetStatus | null;
  /** Where the pet sits, `0..1` in both axes. */
  position: { normalizedX: number; normalizedY: number };
  /** Called as the pet is dragged, so the caller can persist the new spot. */
  onMove: (position: { normalizedX: number; normalizedY: number }) => void;
  /** Called when the pet is tapped, to open the task it reacts to. */
  onPress?: () => void;
  /** The size it is drawn at; the original uses a third of a cell. */
  size?: number;
}

/**
 * The pet that floats over the app: draggable, parked inside the window, and
 * still reporting whatever the Mac is doing. Mirrors the original overlay, which
 * wraps the whole shell and keeps the pet out of the sidebar and the composer.
 */
export function PetCompanion(props: PetCompanionProps): JSX.Element {
  const size = props.size ?? 64;
  const height = Math.round((size * PET_CELL_HEIGHT) / PET_CELL_WIDTH);
  const screen = windowSize();
  const inset = safeArea();
  const layout = (): PetLayoutInput => ({
    containerWidth: screen.width,
    containerHeight: screen.height,
    petWidth: size,
    petHeight: height,
    bottomExclusionHeight: 96,
  });
  const start = signal<{ x: number; y: number } | null>(null);

  const responder = PanResponder.create({
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponder: (_event, gesture) =>
      Math.abs(gesture.dx) > 4 || Math.abs(gesture.dy) > 4,
    onPanResponderGrant: () => {
      start.set(petPoint(props.position, layout()));
    },
    onPanResponderMove: (_event, gesture) => {
      const from = start();
      if (!from) return;
      props.onMove(petNormalizedPosition({ x: from.x + gesture.dx, y: from.y + gesture.dy }, layout()));
    },
    onPanResponderRelease: () => {
      start.set(null);
    },
    onPanResponderTerminate: () => {
      start.set(null);
    },
  });

  const placed = petPoint(props.position, layout());
  return (
    <View
      {...responder.panHandlers}
      testID="pet-companion"
      accessibilityLabel={`Codex pet ${props.petName}`}
      style={{
        position: "absolute",
        left: Math.max(0, placed.x - size / 2),
        top: Math.max(inset.top, placed.y - height / 2),
        width: size,
        height,
      }}
      onPress={props.onPress}
    >
      <PetCanvas
        dataUrl={props.dataUrl}
        phase={props.phase}
        slowMotion={reduceMotion()}
        width={size}
        status={props.status}
      />
    </View>
  );
}
