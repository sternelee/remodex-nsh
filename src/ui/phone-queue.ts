// Follow-ups typed while a turn is still running.
//
// The bridge queues them and sends the next one when the running turn settles, so
// a message is never lost and never claims to have been sent early. What the
// screen owes the user is the same list the bridge is holding: what is waiting,
// what each item says, and the two things worth doing to it — change your mind,
// or steer the running turn with it now.

export interface QueuedPromptRow {
  index: number;
  text: string;
  /** The first line, clipped: a queued prompt can be a whole paragraph. */
  preview: string;
}

const PREVIEW_CHARS = 80;

/** The queued prompts as rows, oldest first. */
export function queuedRows(prompts: string[]): QueuedPromptRow[] {
  return prompts.map((text, index) => ({
    index,
    text,
    preview: previewOf(text),
  }));
}

/** `Queued · 2`, or null when nothing is waiting. */
export function queuedLabel(prompts: string[]): string | null {
  return prompts.length ? `Queued · ${prompts.length}` : null;
}

/** What the panel says about the queue as a whole. */
export function queuedHint(prompts: string[]): string | null {
  if (!prompts.length) return null;
  if (prompts.length === 1) return "Sends when the running turn finishes.";
  return `${prompts.length} follow-ups send in order as each turn finishes.`;
}

/**
 * The list with one item taken out, or null when the index is not in the queue.
 * Returning null instead of an unchanged list lets the caller tell "removed the
 * last item" from "nothing to remove".
 */
export function withoutQueuedPrompt(prompts: string[], index: number): string[] | null {
  if (!Number.isInteger(index) || index < 0 || index >= prompts.length) return null;
  return [...prompts.slice(0, index), ...prompts.slice(index + 1)];
}

function previewOf(text: string): string {
  const first = text.trim().split("\n")[0] ?? "";
  const collapsed = first.replace(/\s+/g, " ").trim();
  return collapsed.length > PREVIEW_CHARS ? `${collapsed.slice(0, PREVIEW_CHARS - 1)}…` : collapsed;
}
