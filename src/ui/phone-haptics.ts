// Haptics the phone plays at the moments the original app plays them.
//
// They are advisory: a headless or desktop host has no taptic engine, and a
// thrown haptic must never interrupt a send or a state change. Every call is
// guarded here instead of at each call site.
import { Haptics } from "nsh/mobile";
import type { HapticImpact, HapticNotification } from "nsh/mobile";

function safe(run: () => void): void {
  try {
    run();
  } catch {
    // A host without haptics simply does not have them.
  }
}

/** A picker or a segmented control changed under the user's finger. */
export function selectionHaptic(): void {
  safe(() => Haptics.selection());
}

/** Something was sent, stopped, or approved. */
export function impactHaptic(style: HapticImpact = "light"): void {
  safe(() => Haptics.impact(style));
}

/** A turn settled; the kind matches how it settled. */
export function outcomeHaptic(method: string): void {
  const kind: HapticNotification = method === "turn/failed" ? "error" : "success";
  safe(() => Haptics.notification(kind));
}
