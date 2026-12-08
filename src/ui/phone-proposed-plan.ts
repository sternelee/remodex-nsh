// The `<proposed_plan>` envelope the runtime wraps a plan in when the model is
// working in plan mode.
//
// The tag is an envelope, not prose: rendering it verbatim shows the user XML
// around their plan. It is parsed out of the message body and shown as a card of
// its own, which is also where the plan's own controls belong.

export interface ProposedPlan {
  /** The plan as the model wrote it, without the envelope. */
  body: string;
  /** The first meaningful line, for a one-line summary or a log entry. */
  summary: string | null;
}

const ENVELOPE = /<proposed_plan>([\s\S]*?)<\/proposed_plan>/i;
const ENVELOPE_GLOBAL = /<proposed_plan>([\s\S]*?)<\/proposed_plan>/gi;

/** The plan in a message body, or null when the body has no envelope. */
export function parseProposedPlan(text: string | null | undefined): ProposedPlan | null {
  if (!text) return null;
  const match = ENVELOPE.exec(text);
  const body = match?.[1]?.trim();
  if (!body) return null;
  return { body, summary: planSummary(body) };
}

/** The body with every envelope removed and the loose blank lines tidied. */
export function stripProposedPlan(text: string): string {
  if (!text) return "";
  const stripped = text.replace(ENVELOPE_GLOBAL, "").replace(/\n{3,}/g, "\n\n").trim();
  return stripped;
}

/** True when a body carries a plan envelope, without paying to parse it twice. */
export function containsProposedPlan(text: string | null | undefined): boolean {
  return Boolean(text && ENVELOPE.test(text));
}

/**
 * The first meaningful line of a plan: bullets, numbers and heading marks are
 * decoration, and a line that is only decoration says nothing.
 */
export function planSummary(body: string): string | null {
  for (const raw of body.split("\n")) {
    const line = raw.replace(/^[\s\-*•#>]+/, "").replace(/^\d+[.)]\s*/, "").trim();
    if (!line) continue;
    return line.length > 120 ? `${line.slice(0, 117)}…` : line;
  }
  return null;
}

/** The prompt that hands an approved plan back to the runtime. */
export function planApprovalPrompt(plan: ProposedPlan): string {
  return `Implement this plan:\n${plan.body}`;
}
