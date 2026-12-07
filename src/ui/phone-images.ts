// Opening an image the turn touched.
//
// The phone should not pull image bytes into the timeline: a row only carries a
// path, and the bytes are asked for when someone taps it. `workspace/readImage`
// returns a downscaled base64 preview plus the metadata that lets the next open
// skip the payload entirely.

import type { JsonValue } from "../core/json";
import { asTrimmedString, isJsonObject } from "../core/json";

export interface PhoneImagePreview {
  path: string;
  fileName: string;
  mimeType: string;
  byteLength: number;
  mtimeMs: number | null;
  previewMaxPixelDimension: number | null;
  /** A `data:` URL ready for `<Image src>`, or "" for an unchanged image. */
  dataUrl: string;
  notModified: boolean;
}

/** The Mac's timeline preview size; matches the original app. */
export const IMAGE_PREVIEW_MAX_PIXEL_DIMENSION = 1_600;

const IMAGE_EXTENSIONS = ["gif", "heic", "heif", "jpeg", "jpg", "png", "svg", "webp"];
const TEXT_EXTENSIONS = [
  "bash", "c", "cc", "cjs", "cpp", "cs", "css", "go", "h", "html", "java", "js", "json",
  "jsx", "kt", "m", "md", "mjs", "mm", "py", "rb", "rs", "scss", "sh", "sql", "swift",
  "toml", "ts", "tsx", "txt", "xml", "yaml", "yml", "zsh",
];
const EXTENSIONLESS_NAMES = ["dockerfile", "gemfile", "makefile", "podfile"];

export function fileExtension(path: string): string {
  const clean = path.split("#")[0]?.split("?")[0] ?? "";
  const name = clean.split("/").pop() ?? clean;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function fileName(path: string): string {
  const clean = path.split("#")[0]?.split("?")[0] ?? path;
  return clean.split("/").pop() || clean;
}

export type PreviewKind = "image" | "text" | "none";

/**
 * Which preview a path wants. Text extensions win, so a `.svg` sitting in a
 * code listing opens as text the way the original's link resolver does, and a
 * file that looks like `github.com/a/b` is a URL, not a path.
 */
export function previewKind(path: string): PreviewKind {
  const trimmed = path.trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.startsWith("#")) return "none";
  const extension = fileExtension(trimmed);
  const name = fileName(trimmed).toLowerCase();
  if (TEXT_EXTENSIONS.includes(extension)) return "text";
  if (IMAGE_EXTENSIONS.includes(extension)) return "image";
  if (EXTENSIONLESS_NAMES.includes(name)) return "text";
  if (trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) return "text";
  return "none";
}

export function isImagePath(path: string): boolean {
  return previewKind(path) === "image";
}

/** A rough MIME type from the extension, for the `data:` URL before the Mac answers. */
export function imageMimeTypeFromPath(path: string): string {
  switch (fileExtension(path)) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "heic":
      return "image/heic";
    case "heif":
      return "image/heif";
    case "svg":
      return "image/svg+xml";
    default:
      return "image/png";
  }
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

export function imagePreviewFrom(
  value: JsonValue | null | undefined,
  fallbackPath: string
): PhoneImagePreview | null {
  if (!isJsonObject(value)) return null;
  const path = asTrimmedString(value.path) || fallbackPath;
  const notModified = value.notModified === true;
  const base64 = asTrimmedString(value.dataBase64);
  if (!base64 && !notModified) return null;
  const mimeType = asTrimmedString(value.mimeType) || imageMimeTypeFromPath(path);
  return {
    path,
    fileName: asTrimmedString(value.fileName) || fileName(path),
    mimeType,
    byteLength: positiveInteger(value.byteLength) ?? 0,
    mtimeMs: typeof value.mtimeMs === "number" ? value.mtimeMs : null,
    previewMaxPixelDimension: positiveInteger(value.previewMaxPixelDimension),
    dataUrl: base64
      ? base64.startsWith("data:")
        ? base64
        : `data:${mimeType};base64,${base64}`
      : "",
    notModified,
  };
}

/** The memo that turns a second open into a `notModified` answer. */
export function imagePreviewMemo(preview: PhoneImagePreview): {
  ifByteLength: number;
  ifMtimeMs?: number;
  ifPreviewMaxPixelDimension?: number;
} {
  const memo: { ifByteLength: number; ifMtimeMs?: number; ifPreviewMaxPixelDimension?: number } = {
    ifByteLength: preview.byteLength,
  };
  if (preview.mtimeMs !== null) memo.ifMtimeMs = preview.mtimeMs;
  if (preview.previewMaxPixelDimension !== null) {
    memo.ifPreviewMaxPixelDimension = preview.previewMaxPixelDimension;
  }
  return memo;
}

/** "photo.png · 240 KB · 1600 px preview" */
export function imagePreviewCaption(preview: PhoneImagePreview): string {
  if (preview.notModified) return `${preview.fileName} · unchanged on the Mac`;
  const size =
    preview.byteLength >= 1024 * 1024
      ? `${(preview.byteLength / (1024 * 1024)).toFixed(1)} MB`
      : preview.byteLength >= 1024
        ? `${Math.round(preview.byteLength / 1024)} KB`
        : `${preview.byteLength} bytes`;
  const scaled = preview.previewMaxPixelDimension
    ? ` · ${preview.previewMaxPixelDimension} px preview`
    : "";
  return `${preview.fileName} · ${size}${scaled}`;
}

/** What the phone says when an image is tapped but it is a text file after all. */
export function previewFallbackNotice(path: string): string {
  return previewKind(path) === "text"
    ? "That path is a text file — opening it as text."
    : "That path is not a file this phone can preview.";
}
