// Previewing a file the turn touched.
//
// The timeline only carries paths, so opening one asks the Mac for the text
// (`workspace/readFile`) and renders it here. The bridge caps the size and
// refuses paths outside the workspace, so this module stays about shape:
// what came back, and how much of it fits in a phone card.

import type { JsonValue } from "../core/json";
import { asTrimmedString, isJsonObject } from "../core/json";

export interface PhoneFilePreview {
  path: string;
  fileName: string;
  byteLength: number;
  mtimeMs: number | null;
  encoding: string;
  content: string;
  lineCount: number;
  /** The Mac answered "same file you already have"; content is empty. */
  notModified: boolean;
}

/** Bodies longer than this are cut in the card; the Mac still caps the payload. */
export const PREVIEW_MAX_LINES = 400;
export const PREVIEW_MAX_CHARS = 24_000;

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function filePreviewFrom(value: JsonValue | null | undefined, fallbackPath: string): PhoneFilePreview | null {
  if (!isJsonObject(value)) return null;
  const path = asTrimmedString(value.path) || fallbackPath;
  const notModified = value.notModified === true;
  const content = asTrimmedString(value.content);
  if (!content && !notModified) return null;
  return {
    path,
    fileName: asTrimmedString(value.fileName) || path.split("/").pop() || path,
    byteLength: numberOrZero(value.byteLength),
    mtimeMs: typeof value.mtimeMs === "number" ? value.mtimeMs : null,
    encoding: asTrimmedString(value.encoding) || "utf-8",
    content,
    lineCount: numberOrZero(value.lineCount) || (content ? content.split("\n").length : 0),
    notModified,
  };
}

/** A one-line header: name, size, and how many lines survived the cut. */
export function previewHeader(preview: PhoneFilePreview): string {
  const size =
    preview.byteLength >= 1024
      ? `${Math.round(preview.byteLength / 1024)} KB`
      : `${preview.byteLength} bytes`;
  if (preview.notModified) return `${preview.fileName} · unchanged on the Mac`;
  const lines = preview.lineCount === 1 ? "1 line" : `${preview.lineCount} lines`;
  return `${preview.fileName} · ${lines} · ${size}`;
}

export interface PhoneFilePreviewBody {
  text: string;
  /** How many lines and characters were dropped, for the "showing first…" note. */
  truncatedLines: number;
  truncatedChars: number;
}

/**
 * Fits a preview into a card. A long file is cut by lines first (a diff of 400
 * lines is still readable) and then by characters, so one enormous line cannot
 * blow past the budget on its own.
 */
export function previewBody(preview: PhoneFilePreview): PhoneFilePreviewBody {
  if (preview.notModified) return { text: "", truncatedLines: 0, truncatedChars: 0 };
  const lines = preview.content.split("\n");
  const kept = lines.slice(0, PREVIEW_MAX_LINES);
  const truncatedLines = lines.length - kept.length;
  let text = kept.join("\n");
  let truncatedChars = 0;
  if (text.length > PREVIEW_MAX_CHARS) {
    truncatedChars = text.length - PREVIEW_MAX_CHARS;
    text = text.slice(0, PREVIEW_MAX_CHARS);
  }
  return { text, truncatedLines, truncatedChars };
}

export function previewFooter(body: PhoneFilePreviewBody): string {
  if (!body.truncatedLines && !body.truncatedChars) return "";
  const parts: string[] = [];
  if (body.truncatedLines) parts.push(`${body.truncatedLines} more lines`);
  if (body.truncatedChars) parts.push(`${body.truncatedChars} more characters`);
  return `Showing the start of the file — ${parts.join(", ")}. Open it on the Mac to see the rest.`;
}

/** Builds the memo the bridge uses to skip re-sending an unchanged file. */
export function previewMemo(preview: PhoneFilePreview): { ifByteLength: number; ifMtimeMs?: number } {
  const memo: { ifByteLength: number; ifMtimeMs?: number } = { ifByteLength: preview.byteLength };
  if (preview.mtimeMs !== null) memo.ifMtimeMs = preview.mtimeMs;
  return memo;
}
