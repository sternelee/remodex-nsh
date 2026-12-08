// The render projection the Swift client calls `TurnTimelineReducer`.
//
// The thread model keeps every row the runtime sent; this module decides what a
// reader actually sees. The original does it in eleven passes over `CodexMessage`
// (Turn/Timeline/TurnTimelineReducer.swift); each pass is reproduced here in the
// same order, because later passes assume what earlier ones did:
//
//   1. drop hidden system markers
//   2. pull a late file-change card back to the turn that owns it
//   3. restore intra-turn order (user → activity → assistant → file changes)
//   4. collapse thinking rows that belong together
//   5. drop thinking rows that only echo a command card
//   6. drop repeated reasoning summaries
//   7. fold duplicate user rows (the local echo and the runtime's echo)
//   8. drop superseded file-change cards
//   9. fold duplicate subagent actions
//  10. drop duplicate assistant rows
//
// Every pass is pure and stable: the same input always yields the same list, and
// order is carried by `orderIndex` rather than array position, so a streaming
// update never reshuffles rows the reader is looking at.

import { utf8ByteLength } from "../bridge/relay-budget";
import type { PlanStep, ThreadMessage } from "./thread-model";

/** Past this many bytes the original stops scanning text for near-duplicates. */
export const LARGE_TEXT_BYTE_LIMIT = 64_000;
/** Below this many bytes a blank string is worth scanning character by character. */
export const SMALL_WHITESPACE_SCAN_BYTE_LIMIT = 512;
/** Rows further apart than this are different rows, not a duplicate echo. */
export const DUPLICATE_WINDOW_MS = 12;
/** The row a manual "push" writes; the timeline never shows it. */
export const MANUAL_PUSH_ITEM_ID = "remodex:manual-push-marker";

function bytesOf(text: string): number {
  return text ? utf8ByteLength(text) : 0;
}

function trimmed(text: string): string {
  return text.trim();
}

/** `normalizedSmallMessageText`: the body, unless it is blank or oversized. */
function smallText(text: string | null | undefined): string | null {
  if (!text) return null;
  if (bytesOf(text) > LARGE_TEXT_BYTE_LIMIT) return null;
  const body = trimmed(text);
  return body ? body : null;
}

/** `hasMeaningfulMessageText`: anything but whitespace, cheaply for big bodies. */
export function hasMeaningfulText(text: string | null | undefined): boolean {
  if (!text) return false;
  if (bytesOf(text) > SMALL_WHITESPACE_SCAN_BYTE_LIMIT) return true;
  return trimmed(text) !== "";
}

function identifier(value: string | null | undefined): string | null {
  if (!value) return null;
  const body = trimmed(value);
  return body ? body : null;
}

function isThinking(message: ThreadMessage): boolean {
  return message.role === "system" && message.kind === "thinking";
}

function isFileChange(message: ThreadMessage): boolean {
  return message.role === "system" && message.kind === "fileChange";
}

function isCommand(message: ThreadMessage): boolean {
  return message.role === "system" && message.kind === "commandExecution";
}

/**
 * Thinking rows sometimes ship Markdown disclosures (`**Heading**` plus a
 * collapsed body). The reducer only ever needs the body to compare two rows, so
 * the disclosure chrome is stripped the same way `ThinkingDisclosureParser` does.
 */
export function thinkingBody(text: string): string {
  const body = (text ?? "").replace(/\r\n/g, "\n");
  if (!body.includes("**")) return body;
  const lines = body.split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    const heading = /^\s*\*\*(.+?)\*\*\s*$/.exec(line);
    if (heading) continue;
    if (/^\s*<!--.*-->\s*$/.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n");
}

/** Whether a thinking row is only the `Thinking...` placeholder. */
function isPlaceholderThinking(text: string | null | undefined): boolean {
  if (!text) return true;
  if (bytesOf(text) > SMALL_WHITESPACE_SCAN_BYTE_LIMIT) return false;
  return thinkingBody(text).trim() === "";
}

function isSmallPlaceholderThinking(text: string | null | undefined): boolean {
  if (!text) return false;
  if (bytesOf(text) > SMALL_WHITESPACE_SCAN_BYTE_LIMIT) return false;
  return trimmed(text).toLowerCase() === "thinking...";
}

/** Item ids the runtime mints for placeholder rows, which never dedupe. */
function isPlaceholderItemId(itemId: string, kind: string): boolean {
  const lowered = itemId.toLowerCase();
  if (lowered.startsWith("rollout:")) return true;
  return kind === "thinking" && (lowered.includes("thinking") || lowered.startsWith("placeholder"));
}

function hasStableThinkingIdentity(message: ThreadMessage): boolean {
  const itemId = identifier(message.itemId);
  if (!itemId) return false;
  return !isPlaceholderItemId(itemId, "thinking");
}

/** 1. The manual-push marker is plumbing, not conversation. */
export function removeHiddenSystemMarkers(messages: ThreadMessage[]): ThreadMessage[] {
  return messages.filter(
    (message) => !(message.role === "system" && message.itemId === MANUAL_PUSH_ITEM_ID),
  );
}

/**
 * 2. A file-change card for an older turn can arrive after the newer turn's
 * output (the runtime streams it late). Move it back under the turn that owns
 * it, but only when a *different* confirmed turn sits in between: a nil-turn
 * user row may still be an in-flight steer of the same run.
 */
export function anchorLateFileChanges(
  messages: ThreadMessage[],
): ThreadMessage[] {
  const lastContentIndexByTurn = new Map<string, number>();
  messages.forEach((message, index) => {
    const turnId = identifier(message.turnId);
    if (!turnId || isFileChange(message)) return;
    lastContentIndexByTurn.set(turnId, index);
  });
  if (lastContentIndexByTurn.size === 0) return messages;

  const relocatedByAnchor = new Map<number, number[]>();
  const relocated = new Set<number>();
  messages.forEach((message, index) => {
    if (!isFileChange(message)) return;
    const turnId = identifier(message.turnId);
    if (!turnId) return;
    const anchor = lastContentIndexByTurn.get(turnId);
    if (anchor === undefined || anchor >= index) return;
    let crossesIntoLaterTurn = false;
    for (let between = anchor + 1; between < index; between += 1) {
      const betweenTurnId = identifier(messages[between]?.turnId);
      if (betweenTurnId && betweenTurnId !== turnId) {
        crossesIntoLaterTurn = true;
        break;
      }
    }
    if (!crossesIntoLaterTurn) return;
    let insertionAnchor = anchor;
    for (let prior = index - 1; prior >= 0; prior -= 1) {
      if (relocated.has(prior)) continue;
      const priorTurnId = identifier(messages[prior]?.turnId);
      if (priorTurnId && priorTurnId === turnId) {
        insertionAnchor = prior;
        break;
      }
    }
    const bucket = relocatedByAnchor.get(insertionAnchor) ?? [];
    bucket.push(index);
    relocatedByAnchor.set(insertionAnchor, bucket);
    relocated.add(index);
  });
  if (relocated.size === 0) return messages;

  const result: ThreadMessage[] = [];
  messages.forEach((message, index) => {
    if (relocated.has(index)) return;
    result.push(message);
    for (const late of relocatedByAnchor.get(index) ?? []) {
      const row = messages[late];
      if (row) result.push(row);
    }
  });
  return result;
}

/** `intraTurnPriority`: where a row belongs inside its turn. */
export function intraTurnPriority(message: ThreadMessage): number {
  if (message.role === "user") return 0;
  if (message.role === "assistant") return 4;
  switch (message.kind) {
    case "thinking":
      return 1;
    case "toolActivity":
    case "commandExecution":
      return 2;
    case "subagentAction":
    case "autoApprovalReview":
      return 3;
    case "chat":
      return 4;
    case "plan":
      return 4;
    case "fileChange":
      return 5;
    case "userInputPrompt":
      return 6;
    default:
      return 4;
  }
}

function isInterleavableActivity(message: ThreadMessage): boolean {
  if (message.role !== "system") return false;
  return (
    message.kind === "thinking" ||
    message.kind === "toolActivity" ||
    message.kind === "commandExecution"
  );
}

function isPostAssistantStatusActivity(message: ThreadMessage): boolean {
  if (message.role !== "system") return false;
  return message.kind === "toolActivity" || message.kind === "commandExecution";
}

/** Trailing file-change cards belong at the end of the turn. */
function moveFileChangesToTurnTail(messages: ThreadMessage[]): ThreadMessage[] {
  if (!messages.some(isFileChange)) return messages;
  return [...messages.filter((message) => !isFileChange(message)), ...messages.filter(isFileChange)];
}

function hasInterleavedUserFlow(messages: ThreadMessage[]): boolean {
  return messages.filter((message) => message.role === "user").length > 1;
}

function hasInterleavedAssistantActivityFlow(messages: ThreadMessage[]): boolean {
  const distinctTexts = new Set<string>();
  const distinctItems = new Set<string>();
  let hasLargeText = false;
  let hasFileChangeCard = false;
  for (const message of messages) {
    if (isFileChange(message)) hasFileChangeCard = true;
    if (message.role !== "assistant") continue;
    const body = smallText(message.text);
    if (body) distinctTexts.add(body);
    else if (hasMeaningfulText(message.text)) hasLargeText = true;
    const itemId = identifier(message.itemId);
    if (itemId) distinctItems.add(itemId);
  }
  if (
    !hasFileChangeCard &&
    (distinctTexts.size > 1 || (hasLargeText && distinctItems.size > 1)) &&
    distinctItems.size > 1
  ) {
    return true;
  }
  let hasActivityBeforeAssistant = false;
  let seenAssistant = false;
  let seenStreamingAssistant = false;
  for (const message of messages) {
    if (message.role === "assistant") {
      seenAssistant = true;
      if (message.isStreaming) seenStreamingAssistant = true;
      continue;
    }
    if (!isInterleavableActivity(message)) continue;
    if (seenStreamingAssistant || (seenAssistant && isPostAssistantStatusActivity(message))) return true;
    if (!seenAssistant) hasActivityBeforeAssistant = true;
    else if (hasActivityBeforeAssistant) return true;
  }
  return false;
}

function hasInterleavedCommandTraceFlow(messages: ThreadMessage[]): boolean {
  let seenCommand = false;
  for (const message of messages) {
    if (isCommand(message)) {
      seenCommand = true;
      continue;
    }
    if (seenCommand && isThinking(message)) return true;
  }
  return false;
}

/**
 * 3. Restore the order a reader expects inside each turn while leaving the rows
 * of every other turn where they are. Turns are permuted in place: the slots a
 * turn already occupies are reused, so a late row from an older turn cannot drag
 * a newer turn around with it.
 */
export function enforceIntraTurnOrder(messages: ThreadMessage[]): ThreadMessage[] {
  const indicesByTurn = new Map<string, number[]>();
  messages.forEach((message, index) => {
    const turnId = identifier(message.turnId);
    if (!turnId) return;
    const bucket = indicesByTurn.get(turnId) ?? [];
    bucket.push(index);
    indicesByTurn.set(turnId, bucket);
  });

  const result = [...messages];
  for (const [turnId, indices] of indicesByTurn) {
    if (indices.length <= 1) continue;
    const first = indices[0]!;
    const last = indices[indices.length - 1]!;
    let crossesStableBoundary = false;
    for (let at = first; at <= last; at += 1) {
      const candidate = result[at];
      if (!candidate) continue;
      const candidateTurnId = identifier(candidate.turnId);
      if (candidateTurnId && candidateTurnId !== turnId) {
        crossesStableBoundary = true;
        break;
      }
      if (
        candidate.role === "user" &&
        (candidate.turnId === null || candidate.turnId === undefined || candidate.turnId === "")
      ) {
        crossesStableBoundary = true;
        break;
      }
    }
    if (crossesStableBoundary) continue;

    const turnMessages = indices.map((at) => result[at]!);
    const chronological = [...turnMessages].sort((left, right) => left.orderIndex - right.orderIndex);

    let sorted: ThreadMessage[];
    if (hasInterleavedUserFlow(chronological)) {
      sorted = moveFileChangesToTurnTail(chronological);
    } else if (
      hasInterleavedAssistantActivityFlow(chronological) ||
      hasInterleavedCommandTraceFlow(chronological)
    ) {
      const userCount = chronological.filter((message) => message.role === "user").length;
      const openingUserId =
        userCount === 1 ? chronological.find((message) => message.role === "user")?.id ?? null : null;
      const ordered = [...chronological];
      if (openingUserId) {
        const at = ordered.findIndex((message) => message.id === openingUserId);
        if (at > 0) {
          const [opening] = ordered.splice(at, 1);
          if (opening) ordered.unshift(opening);
        }
      }
      sorted = moveFileChangesToTurnTail(ordered);
    } else {
      sorted = [...turnMessages].sort((left, right) => {
        const difference = intraTurnPriority(left) - intraTurnPriority(right);
        if (difference !== 0) return difference;
        return left.orderIndex - right.orderIndex;
      });
    }

    indices.forEach((slot, position) => {
      const replacement = sorted[position];
      if (replacement) result[slot] = replacement;
    });
  }
  return result;
}

/** Whether two thinking snapshots describe the same reasoning. */
function thinkingSnapshotsOverlap(previous: ThreadMessage, incoming: ThreadMessage): boolean {
  if (
    bytesOf(previous.text) > LARGE_TEXT_BYTE_LIMIT ||
    bytesOf(incoming.text) > LARGE_TEXT_BYTE_LIMIT
  ) {
    return true;
  }
  const previousText = trimmed(thinkingBody(previous.text));
  const incomingText = trimmed(thinkingBody(incoming.text));
  if (!previousText || !incomingText) return !previousText || !incomingText;
  const previousLower = previousText.toLowerCase();
  const incomingLower = incomingText.toLowerCase();
  return (
    previousLower === incomingLower ||
    previousLower.includes(incomingLower) ||
    incomingLower.includes(previousLower)
  );
}

function thinkingTurnScopeCompatible(previous: ThreadMessage, incoming: ThreadMessage): boolean {
  const previousTurnId = identifier(previous.turnId);
  const incomingTurnId = identifier(incoming.turnId);
  if (!previousTurnId || !incomingTurnId) return true;
  return previousTurnId === incomingTurnId;
}

function shouldMergeThinkingRows(previous: ThreadMessage, incoming: ThreadMessage): boolean {
  const previousItemId = identifier(previous.itemId);
  const incomingItemId = identifier(incoming.itemId);
  if (previousItemId && incomingItemId && previousItemId === incomingItemId) return true;
  if (!thinkingTurnScopeCompatible(previous, incoming)) return false;
  if (isPlaceholderThinking(previous.text)) return true;
  const previousStable = hasStableThinkingIdentity(previous);
  const incomingStable = hasStableThinkingIdentity(incoming);
  if (previousStable && incomingStable && previousItemId && incomingItemId) return false;
  if (isPlaceholderThinking(incoming.text)) return !previousStable;
  if (!previousStable || !incomingStable) return thinkingSnapshotsOverlap(previous, incoming);
  return false;
}

/** `mergeThinkingText`: keep the fuller snapshot, never the placeholder. */
export function mergeThinkingText(existing: string, incoming: string): string {
  if (bytesOf(existing) > LARGE_TEXT_BYTE_LIMIT || bytesOf(incoming) > LARGE_TEXT_BYTE_LIMIT) {
    if (!hasMeaningfulText(incoming)) return existing;
    if (!hasMeaningfulText(existing)) return incoming;
    if (isSmallPlaceholderThinking(incoming)) return existing;
    if (isSmallPlaceholderThinking(existing)) return incoming;
    return bytesOf(incoming) >= bytesOf(existing) ? incoming : existing;
  }
  const existingTrimmed = trimmed(existing);
  const incomingTrimmed = trimmed(incoming);
  if (!incomingTrimmed) return existingTrimmed;
  if (!existingTrimmed) return incomingTrimmed;
  const existingLower = existingTrimmed.toLowerCase();
  const incomingLower = incomingTrimmed.toLowerCase();
  if (incomingLower === "thinking...") return existingTrimmed;
  if (existingLower === "thinking...") return incomingTrimmed;
  if (incomingLower === existingLower) return incomingTrimmed;
  if (incomingTrimmed.includes(existingTrimmed)) return incomingTrimmed;
  if (existingTrimmed.includes(incomingTrimmed)) return existingTrimmed;
  return `${existingTrimmed}\n${incomingTrimmed}`;
}

/**
 * 4. Thinking arrives as many snapshots of one growing thought. Fold them into
 * the row that already sits there instead of stacking "Thinking…" rows.
 */
export function collapseThinkingMessages(messages: ThreadMessage[]): ThreadMessage[] {
  const result: ThreadMessage[] = [];
  for (const message of messages) {
    if (!isThinking(message)) {
      result.push(message);
      continue;
    }
    let target = -1;
    for (let at = result.length - 1; at >= 0; at -= 1) {
      const candidate = result[at]!;
      if (candidate.role === "assistant" || candidate.role === "user") break;
      if (!isThinking(candidate)) continue;
      if (shouldMergeThinkingRows(candidate, message)) {
        target = at;
        break;
      }
    }
    if (target < 0) {
      result.push(message);
      continue;
    }
    const previous = result[target]!;
    result[target] = {
      ...previous,
      text: hasMeaningfulText(message.text)
        ? mergeThinkingText(previous.text, message.text)
        : previous.text,
      isStreaming: message.isStreaming,
      turnId: message.turnId ?? previous.turnId,
      itemId: message.itemId ?? previous.itemId,
    };
  }
  return result;
}

/** `commandActivityKey`: "running git status" → "git status". */
export function commandActivityKey(text: string): string | null {
  const body = trimmed(text);
  if (!body) return null;
  const tokens = body.split(/\s+/);
  if (tokens.length < 2) return null;
  const status = (tokens[0] ?? "").toLowerCase();
  if (status !== "running" && status !== "completed" && status !== "failed" && status !== "stopped") {
    return null;
  }
  const command = trimmed(tokens.slice(1).join(" ")).toLowerCase();
  return command ? command : null;
}

/**
 * 5. A command card already shows its command; a thinking row that only repeats
 * "running git status" is noise. Drop the row, not the card.
 */
export function removeThinkingCommandEchoes(messages: ThreadMessage[]): ThreadMessage[] {
  const keysByTurn = new Map<string, Set<string>>();
  for (const message of messages) {
    if (!isCommand(message)) continue;
    const turnId = identifier(message.turnId);
    if (!turnId) continue;
    const key = commandActivityKey(message.text);
    if (!key) continue;
    const keys = keysByTurn.get(turnId) ?? new Set<string>();
    keys.add(key);
    keysByTurn.set(turnId, keys);
  }
  if (keysByTurn.size === 0) return messages;
  return messages.filter((message) => {
    if (!isThinking(message)) return true;
    const turnId = identifier(message.turnId);
    if (!turnId) return true;
    const keys = keysByTurn.get(turnId);
    if (!keys) return true;
    if (bytesOf(message.text) > LARGE_TEXT_BYTE_LIMIT) return true;
    const lines = thinkingBody(message.text)
      .split("\n")
      .map((line) => trimmed(line))
      .filter((line) => line !== "");
    if (lines.length === 0) return true;
    const allEchoes = lines.every((line) => {
      const key = commandActivityKey(line);
      return key !== null && keys.has(key);
    });
    return !allEchoes;
  });
}

const REASONING_SECTION = /^\s*\*\*(.+?)\*\*\s*$/;

/**
 * 6. A reasoning summary can repeat a section the turn already showed. Keep the
 * first title, drop the repeats, and rebuild the row from what survived.
 */
export function removeDuplicateReasoningSummaries(messages: ThreadMessage[]): ThreadMessage[] {
  const seenByTurn = new Map<string, Set<string>>();
  const result: ThreadMessage[] = [];
  for (const message of messages) {
    if (!isThinking(message) || bytesOf(message.text) > LARGE_TEXT_BYTE_LIMIT) {
      result.push(message);
      continue;
    }
    const turnId = identifier(message.turnId);
    if (!turnId || !message.text.includes("**")) {
      result.push(message);
      continue;
    }
    const lines = message.text.replace(/\r\n/g, "\n").split("\n");
    const titles: string[] = [];
    for (const line of lines) {
      const heading = REASONING_SECTION.exec(line);
      if (heading && heading[1]) titles.push(heading[1]);
    }
    // Only a row of headings is a summary; anything with prose is left alone.
    const summaryOnly = titles.length > 0 && lines.every((line) => {
      if (!trimmed(line)) return true;
      if (REASONING_SECTION.test(line)) return true;
      return /^\s*<!--.*-->\s*$/.test(line);
    });
    if (!summaryOnly) {
      result.push(message);
      continue;
    }
    const seen = seenByTurn.get(turnId) ?? new Set<string>();
    const fresh = titles.filter((title) => {
      const key = trimmed(title).toLowerCase();
      if (!key) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    seenByTurn.set(turnId, seen);
    if (fresh.length === 0) continue;
    const text =
      fresh.length === titles.length
        ? message.text
        : fresh.map((title) => `**${title}**\n\n<!-- -->`).join("\n\n");
    result.push({ ...message, text });
  }
  return result;
}

/** Canonical form of a user body, so `@file` spellings compare equal. */
export function canonicalUserBody(text: string): string {
  return trimmed(text).replace(/\s+/g, " ").toLowerCase();
}

/** `$skill`, `/skill` and `@plugin` mentions written inside a body. */
const INLINE_MENTION = /(?<!\S)([$/@])([A-Za-z0-9][A-Za-z0-9._-]*)(?=[\s,.;:!?)\]}>]|$)/g;

function displayNameForMention(name: string): string {
  const parts = trimmed(name)
    .split(/[-_]/)
    .filter((part) => part !== "")
    .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1).toLowerCase());
  return parts.length ? parts.join(" ") : name;
}

function removeBoundedPhrase(phrase: string, text: string): string {
  const body = trimmed(phrase);
  if (!body) return text;
  const escaped = body.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?<!\\S)${escaped}(?=[\\s,.;:!?)\\]}>]|$)`, "gi");
  return text.replace(pattern, "");
}

/**
 * Whether two user rows say the same thing. The runtime re-sends a prompt with
 * its mention metadata expanded, so compare the bodies with mentions removed.
 */
export function userTextsMatch(left: string, right: string): boolean {
  if (bytesOf(left) > LARGE_TEXT_BYTE_LIMIT || bytesOf(right) > LARGE_TEXT_BYTE_LIMIT) {
    return left === right;
  }
  if (canonicalUserBody(left) === canonicalUserBody(right)) return true;
  const lhs = mentionProfile(left);
  const rhs = mentionProfile(right);
  if (!lhs.hasMentions || !rhs.hasMentions) return false;
  // The same skill written `$x` and `/x` is one mention; a *different* skill is
  // a different prompt even though the bodies match.
  return lhs.body === rhs.body && sameSet(lhs.skills, rhs.skills) && sameSet(lhs.plugins, rhs.plugins);
}

interface MentionProfile {
  body: string;
  hasMentions: boolean;
  skills: string[];
  plugins: string[];
}

function sameSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}

/** Splits a body into its text and the `$skill`, `/skill` and `@plugin` names. */
function mentionProfile(text: string): MentionProfile {
  let body = text;
  const skills: string[] = [];
  const plugins: string[] = [];
  for (const match of text.matchAll(INLINE_MENTION)) {
    const trigger = match[1];
    const name = (match[2] ?? "").toLowerCase();
    if (!name) continue;
    if (trigger === "@") plugins.push(name);
    else skills.push(name);
  }
  const uniqueSkills = [...new Set(skills)];
  const uniquePlugins = [...new Set(plugins)];
  for (const skill of uniqueSkills) {
    body = removeBoundedPhrase(`$${skill}`, body);
    body = removeBoundedPhrase(`/${skill}`, body);
    body = removeBoundedPhrase(displayNameForMention(skill), body);
  }
  for (const plugin of uniquePlugins) {
    body = removeBoundedPhrase(`@${plugin}`, body);
  }
  body = canonicalUserBody(body).replace(INLINE_MENTION, "").replace(/\s+/g, " ").trim();
  return {
    body,
    hasMentions: uniqueSkills.length > 0 || uniquePlugins.length > 0,
    skills: uniqueSkills,
    plugins: uniquePlugins,
  };
}

function isFallbackTimestamp(createdAt: number | null): boolean {
  // Epoch-ish values come from history fallbacks that never saw the server.
  return createdAt === null || createdAt < 946_684_800_000;
}

function shouldMergeUserRows(previous: ThreadMessage, incoming: ThreadMessage): boolean {
  if (previous.role !== "user" || incoming.role !== "user") return false;
  if (previous.threadId !== incoming.threadId) return false;
  if (!userTextsMatch(previous.text, incoming.text)) return false;
  const previousTurnId = identifier(previous.turnId);
  const incomingTurnId = identifier(incoming.turnId);
  if (previousTurnId && incomingTurnId) {
    if (previousTurnId !== incomingTurnId) return false;
    if (isFallbackTimestamp(previous.createdAt) || isFallbackTimestamp(incoming.createdAt)) return true;
    return timestampsClose(previous.createdAt, incoming.createdAt);
  }
  const bindsTurn = previousTurnId === null && incomingTurnId !== null;
  if (bindsTurn) return true;
  return timestampsClose(previous.createdAt, incoming.createdAt);
}

function timestampsClose(left: number | null, right: number | null): boolean {
  if (left === null || right === null) return left === right;
  return Math.abs(right - left) <= DUPLICATE_WINDOW_MS * 1000;
}

/** 7. Fold the phone's optimistic row into the runtime's echo of the same text. */
export function removeDuplicateUserMessages(messages: ThreadMessage[]): ThreadMessage[] {
  const result: ThreadMessage[] = [];
  for (const message of messages) {
    if (message.role !== "user") {
      result.push(message);
      continue;
    }
    const matches: number[] = [];
    for (let at = result.length - 1; at >= 0; at -= 1) {
      const candidate = result[at]!;
      if (shouldMergeUserRows(candidate, message)) matches.push(at);
    }
    const previousIndex = matches.length === 1 ? matches[0] : undefined;
    if (previousIndex === undefined) {
      result.push(message);
      continue;
    }
    const previous = result[previousIndex]!;
    result[previousIndex] = {
      ...previous,
      turnId: previous.turnId ?? message.turnId,
      itemId: previous.itemId ?? message.itemId,
      // A confirmed echo carries the body the runtime actually stored.
      text: hasMeaningfulText(message.text) ? message.text : previous.text,
      createdAt:
        isFallbackTimestamp(previous.createdAt) && !isFallbackTimestamp(message.createdAt)
          ? message.createdAt
          : previous.createdAt,
    };
  }
  return result;
}

interface FileChangeSignature {
  turnId: string;
  paths: string[];
  text: string;
  completed: boolean;
  aggregate: boolean;
}

function fileChangeSignature(message: ThreadMessage): FileChangeSignature | null {
  if (!isFileChange(message)) return null;
  const turnId = identifier(message.turnId) ?? "";
  const body = smallText(message.text) ?? "";
  const paths = body
    .split("\n")
    .map((line) => trimmed(line))
    .filter((line) => line !== "")
    .map((line) => line.replace(/^[+\-*]\s*/, ""))
    .filter((line) => line.includes("/") || /\.[A-Za-z0-9]+$/.test(line));
  return {
    turnId,
    paths,
    text: canonicalUserBody(body),
    completed: !message.isStreaming,
    // "3 files changed" style rows summarise many patches.
    aggregate: paths.length > 1,
  };
}

function sameFiles(left: FileChangeSignature, right: FileChangeSignature): boolean {
  if (left.paths.length === 0 || right.paths.length === 0) return false;
  const leftSet = new Set(left.paths);
  return right.paths.every((path) => leftSet.has(path));
}

function fileChangeSupersedes(newer: FileChangeSignature, older: FileChangeSignature): boolean {
  if (newer.turnId !== older.turnId) return false;
  if (newer.text === older.text) return !newer.completed === false || true;
  return sameFiles(newer, older);
}

function aggregateAbsorbs(aggregate: FileChangeSignature, card: FileChangeSignature): boolean {
  if (!aggregate.aggregate || aggregate.turnId !== card.turnId) return false;
  if (card.paths.length === 0) return false;
  const known = new Set(aggregate.paths);
  return card.paths.every((path) => known.has(path));
}

/**
 * 8. The runtime re-sends a file-change card each time the patch grows. Keep the
 * newest card for a turn and drop the ones it supersedes.
 */
export function removeDuplicateFileChanges(messages: ThreadMessage[]): ThreadMessage[] {
  const signatures = messages.map(fileChangeSignature);
  const slots: number[] = [];
  signatures.forEach((signature, index) => {
    if (signature) slots.push(index);
  });
  if (slots.length <= 1) return messages;

  const superseded = new Set<number>();
  for (let outer = 0; outer < slots.length; outer += 1) {
    const olderIndex = slots[outer]!;
    const older = signatures[olderIndex];
    if (!older || superseded.has(olderIndex)) continue;
    for (let inner = outer + 1; inner < slots.length; inner += 1) {
      const newerIndex = slots[inner]!;
      const newer = signatures[newerIndex];
      if (!newer || superseded.has(newerIndex)) continue;
      if (fileChangeSupersedes(newer, older) || aggregateAbsorbs(newer, older)) {
        superseded.add(olderIndex);
        break;
      }
      if (aggregateAbsorbs(older, newer)) superseded.add(newerIndex);
    }
  }
  if (superseded.size === 0) return messages;
  return messages.filter((_, index) => !superseded.has(index));
}

/**
 * 9. Subagent cards arrive as a start row and a finish row for the same action;
 * keep the later one so the reader sees the outcome.
 */
export function removeDuplicateSubagentActions(messages: ThreadMessage[]): ThreadMessage[] {
  const result: ThreadMessage[] = [];
  for (const message of messages) {
    const previous = result[result.length - 1];
    const sameAction =
      previous !== undefined &&
      previous.role === "system" &&
      previous.kind === "subagentAction" &&
      message.role === "system" &&
      message.kind === "subagentAction" &&
      (previous.subagentName ?? "") === (message.subagentName ?? "") &&
      (identifier(previous.turnId) ?? "") === (identifier(message.turnId) ?? "");
    if (!sameAction) {
      result.push(message);
      continue;
    }
    result[result.length - 1] = {
      ...message,
      orderIndex: previous.orderIndex,
      text: hasMeaningfulText(message.text) ? message.text : previous.text,
    };
  }
  return result;
}

/** 10. Drop assistant rows the runtime replayed verbatim. */
export function removeDuplicateAssistantMessages(messages: ThreadMessage[]): ThreadMessage[] {
  const seenKeys = new Set<string>();
  const seenNoTurnByText = new Map<string, number | null>();
  const seenTurnText = new Map<string, { createdAt: number | null; stable: boolean }>();
  const result: ThreadMessage[] = [];
  for (const message of messages) {
    if (message.role !== "assistant" || !hasMeaningfulText(message.text)) {
      result.push(message);
      continue;
    }
    const turnId = identifier(message.turnId);
    if (turnId) {
      const body = smallText(message.text);
      if (body) {
        const scope = identifier(message.itemId) ?? "no-item";
        const key = `${turnId}|${scope}|${body}`;
        if (seenKeys.has(key)) continue;
        const stable = identifier(message.itemId) !== null;
        const turnKey = `${turnId}|${body}`;
        const previous = seenTurnText.get(turnKey);
        if (previous && timestampsClose(previous.createdAt, message.createdAt) && (!previous.stable || !stable)) {
          continue;
        }
        seenKeys.add(key);
        seenTurnText.set(turnKey, { createdAt: message.createdAt, stable });
      }
      result.push(message);
      continue;
    }
    const body = smallText(message.text);
    if (body) {
      const previous = seenNoTurnByText.get(body);
      if (previous !== undefined && timestampsClose(previous, message.createdAt)) continue;
      seenNoTurnByText.set(body, message.createdAt);
    }
    result.push(message);
  }
  return result;
}

/** Runs every pass in the original's order. */
export function projectTimeline(messages: ThreadMessage[]): ThreadMessage[] {
  let projected = removeHiddenSystemMarkers(messages);
  projected = anchorLateFileChanges(projected);
  projected = enforceIntraTurnOrder(projected);
  projected = collapseThinkingMessages(projected);
  projected = removeThinkingCommandEchoes(projected);
  projected = removeDuplicateReasoningSummaries(projected);
  projected = removeDuplicateUserMessages(projected);
  projected = removeDuplicateFileChanges(projected);
  projected = removeDuplicateSubagentActions(projected);
  projected = removeDuplicateAssistantMessages(projected);
  return projected;
}

/**
 * The assistant row a reader should follow while a turn streams: the newest row
 * the active turn produced, else the newest streaming row.
 */
export function assistantResponseMessageId(
  messages: ThreadMessage[],
  activeTurnId: string | null,
): string | null {
  if (activeTurnId) {
    for (let at = messages.length - 1; at >= 0; at -= 1) {
      const message = messages[at]!;
      if (message.role === "assistant" && message.turnId === activeTurnId) return message.id;
    }
  }
  for (let at = messages.length - 1; at >= 0; at -= 1) {
    const message = messages[at]!;
    if (message.role === "assistant" && message.isStreaming) return message.id;
  }
  return null;
}

/** Plan rows for the composer's plan strip, in the order the model emitted them. */
export function planRowsFrom(steps: PlanStep[]): Array<{ index: number; text: string; status: string }> {
  return steps.map((step, index) => ({ index, text: step.step, status: step.status }));
}
