// Mirrors phodex-bridge/src/session-jsonl-history.js at the level the phone needs:
// turn a Codex rollout JSONL into ordered thread messages, and keep reading the
// tail so the phone sees the same conversation the desktop app is showing.

import type { JsonValue } from "../core/json";
import { asNumber, asTrimmedString, isJsonObject } from "../core/json";

export const DEFAULT_HISTORY_TAIL_BYTES = 1024 * 1024;
export const MAX_HISTORY_MESSAGES = 500;

export interface HistoryMessage {
  id: string;
  role: "user" | "assistant" | "system";
  kind: "chat" | "thinking" | "toolActivity" | "fileChange" | "commandExecution";
  text: string;
  createdAt: number;
  itemId: string;
}

export interface HistoryRolloutLine {
  type?: string;
  payload?: unknown;
}

function contentText(payload: Record<string, JsonValue>): string {
  const content = payload.content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const entry of content) {
    if (!isJsonObject(entry)) continue;
    const type = asTrimmedString(entry.type);
    if (type === "input_text" || type === "output_text" || type === "text" || type === "summary_text") {
      const text = asTrimmedString(entry.text);
      if (text) parts.push(text);
    }
  }
  return parts.join("\n").trim();
}

function reasoningText(payload: Record<string, JsonValue>): string {
  const summary = payload.summary;
  if (!Array.isArray(summary)) return "";
  const parts: string[] = [];
  for (const entry of summary) {
    if (!isJsonObject(entry)) continue;
    const text = asTrimmedString(entry.text);
    if (text) parts.push(text);
  }
  return parts.join("\n").trim();
}

/** Maps one rollout line to the message the phone should render, if any. */
export function historyMessageFromLine(line: HistoryRolloutLine, index: number, createdAt: number): HistoryMessage | null {
  const payload = line.payload;
  if (!isJsonObject(payload)) return null;
  const type = asTrimmedString(payload.type);
  const baseId = asTrimmedString(payload.id) || `line-${index}`;

  if (type === "message") {
    const role = asTrimmedString(payload.role);
    if (role !== "user" && role !== "assistant" && role !== "system") return null;
    const text = contentText(payload);
    if (!text) return null;
    return { id: baseId, role, kind: "chat", text, createdAt, itemId: baseId };
  }
  if (type === "reasoning") {
    const text = reasoningText(payload);
    if (!text) return null;
    return { id: baseId, role: "assistant", kind: "thinking", text, createdAt, itemId: baseId };
  }
  const name =
    type === "function_call" || type === "custom_tool_call" || type === "local_shell_call"
      ? asTrimmedString(payload.name) || type
      : "";
  if (name) {
    const args = asTrimmedString(payload.arguments) || asTrimmedString(payload.input);
    return {
      id: baseId,
      role: "assistant",
      kind: type === "local_shell_call" ? "commandExecution" : "toolActivity",
      text: args ? `${name} ${args}` : name,
      createdAt,
      itemId: baseId,
    };
  }
  const output = asTrimmedString(payload.output);
  if (output) {
    return { id: baseId, role: "assistant", kind: "toolActivity", text: output, createdAt, itemId: baseId };
  }
  return null;
}

export interface ParsedHistory {
  messages: HistoryMessage[];
  totalLines: number;
  lastTimestamp: number | null;
}

/** Parses a whole rollout tail; broken JSON lines are skipped like the bridge does. */
export function parseRolloutHistory(text: string, options: { fallbackNow?: number; limit?: number } = {}): ParsedHistory {
  const limit = options.limit ?? MAX_HISTORY_MESSAGES;
  const fallbackNow = options.fallbackNow ?? 0;
  const messages: HistoryMessage[] = [];
  let totalLines = 0;
  let lastTimestamp: number | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(line) as JsonValue;
    } catch {
      continue;
    }
    if (!isJsonObject(parsed)) continue;
    totalLines += 1;
    const record = parsed as unknown as HistoryRolloutLine;
    const timestamp = asNumber((record as { timestamp?: unknown }).timestamp);
    if (typeof timestamp === "number") {
      lastTimestamp = timestamp > 1e10 ? timestamp : timestamp * 1000;
    }
    const message = historyMessageFromLine(record, totalLines, lastTimestamp ?? fallbackNow);
    if (message) messages.push(message);
  }
  return { messages: messages.slice(Math.max(0, messages.length - limit)), totalLines, lastTimestamp };
}

/** Appends only the messages the phone has not seen yet (by item id). */
export function appendNewMessages(
  known: Set<string>,
  messages: HistoryMessage[],
): HistoryMessage[] {
  const fresh: HistoryMessage[] = [];
  for (const message of messages) {
    if (known.has(message.id)) continue;
    known.add(message.id);
    fresh.push(message);
  }
  return fresh;
}
