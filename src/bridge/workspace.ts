// Read-only workspace access for the phone (file text and image bytes).
// Mirrors phodex-bridge/src/workspace-handler.js workspaceReadFile/workspaceReadImage.

export const MAX_TEXT_FILE_READ_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGE_READ_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGE_PREVIEW_PIXEL_DIMENSION = 2048;
export const MIN_IMAGE_PREVIEW_PIXEL_DIMENSION = 32;

export const IMAGE_MIME_TYPES_BY_EXTENSION: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
};

export class WorkspaceError extends Error {
  errorCode: string;
  userMessage: string;

  constructor(errorCode: string, userMessage: string) {
    super(userMessage);
    this.name = "WorkspaceError";
    this.errorCode = errorCode;
    this.userMessage = userMessage;
  }
}

export function workspaceError(errorCode: string, userMessage: string): WorkspaceError {
  return new WorkspaceError(errorCode, userMessage);
}

export interface WorkspaceFileStat {
  size: number;
  mtimeMs: number;
  isFile: boolean;
  isDirectory: boolean;
}

/** Only the syscalls the handlers need; the nsh host provides an fs-backed impl. */
export interface WorkspaceFileSystem {
  stat(path: string): Promise<WorkspaceFileStat | null>;
  readBytes(path: string): Promise<Uint8Array>;
  readHeader(path: string, length: number): Promise<Uint8Array>;
  realpath(path: string): Promise<string | null>;
  /** Async on hosts whose `fs` has no synchronous stat (the nsh sandbox). */
  isDirectory(path: string): boolean | Promise<boolean>;
  /** Resolves a possibly-relative path without touching the disk. */
  resolve(base: string, target: string): string;
  isAbsolute(path: string): boolean;
}

export interface WorkspaceReadFileParams {
  path?: unknown;
  filePath?: unknown;
  localPath?: unknown;
  cwd?: unknown;
  currentWorkingDirectory?: unknown;
  includeContent?: unknown;
  metadataOnly?: unknown;
  ifNoneMatchMtimeMs?: unknown;
  knownMtimeMs?: unknown;
}

export interface WorkspaceReadFileResult {
  path: string;
  fileName: string;
  byteLength: number;
  mtimeMs: number;
  encoding: "utf-8";
  content?: string;
  lineCount?: number;
  notModified?: boolean;
}

export interface WorkspaceReadImageParams extends WorkspaceReadFileParams {
  maxPixelDimension?: unknown;
  previewMaxPixelDimension?: unknown;
}

export interface WorkspaceReadImageResult {
  path: string;
  fileName: string;
  mimeType: string;
  byteLength: number;
  mtimeMs: number;
  previewMaxPixelDimension?: number;
  dataByteLength?: number;
  dataBase64?: string;
  notModified?: boolean;
}

export interface WorkspaceOperations {
  readFile(params: WorkspaceReadFileParams): Promise<WorkspaceReadFileResult>;
  readImage(params: WorkspaceReadImageParams): Promise<WorkspaceReadImageResult>;
  /** base64 of a byte array, exposed for callers that assemble their own replies. */
  toBase64(bytes: Uint8Array): string;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  let output = "";
  let index = 0;
  for (; index + 2 < bytes.length; index += 3) {
    const chunk = (bytes[index] << 16) | (bytes[index + 1] << 8) | bytes[index + 2];
    output += BASE64_ALPHABET[(chunk >> 18) & 63];
    output += BASE64_ALPHABET[(chunk >> 12) & 63];
    output += BASE64_ALPHABET[(chunk >> 6) & 63];
    output += BASE64_ALPHABET[chunk & 63];
  }
  const remaining = bytes.length - index;
  if (remaining === 1) {
    const chunk = bytes[index] << 16;
    output += BASE64_ALPHABET[(chunk >> 18) & 63];
    output += BASE64_ALPHABET[(chunk >> 12) & 63];
    output += "==";
  } else if (remaining === 2) {
    const chunk = (bytes[index] << 16) | (bytes[index + 1] << 8);
    output += BASE64_ALPHABET[(chunk >> 18) & 63];
    output += BASE64_ALPHABET[(chunk >> 12) & 63];
    output += BASE64_ALPHABET[(chunk >> 6) & 63];
    output += "=";
  }
  return output;
}

export function extensionMimeType(path: string): string | null {
  const lower = path.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return null;
  return IMAGE_MIME_TYPES_BY_EXTENSION[lower.slice(dot)] ?? null;
}

/** Magic-byte sniffing so a mislabeled `.txt` image still renders on the phone. */
export function sniffImageMimeType(header: Uint8Array): string | null {
  const bytes = header;
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return "image/gif";
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return "image/heic";
  }
  const head = decodeAsciiPrefix(bytes, 64).trimStart().toLowerCase();
  if (head.startsWith("<svg") || head.startsWith("<?xml")) return "image/svg+xml";
  return null;
}

function decodeAsciiPrefix(bytes: Uint8Array, length: number): string {
  const limit = Math.min(length, bytes.length);
  let out = "";
  for (let index = 0; index < limit; index += 1) out += String.fromCharCode(bytes[index]);
  return out;
}

export function countLines(content: string): number {
  if (!content) return 0;
  let count = 1;
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) count += 1;
  }
  return count;
}

export function isPathInside(candidate: string, root: string): boolean {
  const normalizedRoot = root.endsWith("/") ? root.slice(0, -1) : root;
  if (candidate === normalizedRoot) return true;
  return candidate.startsWith(`${normalizedRoot}/`);
}

function firstNonEmptyString(candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function normalizePreviewPixelDimension(params: WorkspaceReadImageParams): number | null {
  const requested = Number(params.maxPixelDimension ?? params.previewMaxPixelDimension);
  if (!Number.isFinite(requested) || requested <= 0) return null;
  return Math.min(
    MAX_IMAGE_PREVIEW_PIXEL_DIMENSION,
    Math.max(MIN_IMAGE_PREVIEW_PIXEL_DIMENSION, Math.round(requested)),
  );
}

function basename(path: string): string {
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

export interface WorkspaceOptions {
  fs: WorkspaceFileSystem;
  /** Non-repo fallbacks the phone may read images from (Codex cache, temp dirs). */
  imageRoots?: string[];
  /** Optional byte shrinker so preview requests do not ship full-resolution PNGs. */
  shrinkImage?: (bytes: Uint8Array, maxPixelDimension: number) => Promise<Uint8Array>;
}

export function createWorkspaceOperations(options: WorkspaceOptions): WorkspaceOperations {
  const fs = options.fs;
  const imageRoots = options.imageRoots ?? [];

  async function resolveCwd(params: WorkspaceReadFileParams): Promise<string> {
    const requested = firstNonEmptyString([params.cwd, params.currentWorkingDirectory]);
    if (!requested) {
      throw workspaceError("missing_working_directory", "Workspace actions require a bound local working directory.");
    }
    if (!(await fs.isDirectory(requested))) {
      throw workspaceError("missing_working_directory", "The requested local working directory does not exist on this Mac.");
    }
    return requested;
  }

  async function resolveWithinRoot(cwd: string, requested: string, errorCode: string, message: string) {
    const absolute = fs.isAbsolute(requested) ? requested : fs.resolve(cwd, requested);
    const realPath = await fs.realpath(absolute);
    if (!realPath) return null;
    const realRoot = await fs.realpath(cwd);
    if (!realRoot || !isPathInside(realPath, realRoot)) {
      throw workspaceError(errorCode, message);
    }
    return realPath;
  }

  async function readFile(params: WorkspaceReadFileParams): Promise<WorkspaceReadFileResult> {
    const requestedPath = firstNonEmptyString([params.path, params.filePath, params.localPath]);
    if (!requestedPath) {
      throw workspaceError("missing_file_path", "The request must include a file path.");
    }
    const cwd = await resolveCwd(params);
    const realPath = await resolveWithinRoot(
      cwd,
      requestedPath,
      "file_path_not_allowed",
      "Only files in the current workspace can be viewed.",
    );
    if (!realPath) throw workspaceError("file_not_found", "The file no longer exists on this Mac.");
    const stat = await fs.stat(realPath);
    if (!stat || !stat.isFile) throw workspaceError("file_not_found", "The path is not a file.");
    if (stat.size > MAX_TEXT_FILE_READ_BYTES) {
      throw workspaceError(
        "file_too_large",
        "This file is too large to send to the phone. Open it on the Mac or ask for a smaller excerpt.",
      );
    }

    const result: WorkspaceReadFileResult = {
      path: realPath,
      fileName: basename(realPath),
      byteLength: stat.size,
      mtimeMs: stat.mtimeMs,
      encoding: "utf-8",
    };
    if (params.includeContent === false || params.metadataOnly === true) return result;

    const knownMtime = Number(params.ifNoneMatchMtimeMs ?? params.knownMtimeMs);
    if (Number.isFinite(knownMtime) && knownMtime > 0 && knownMtime === stat.mtimeMs) {
      return { ...result, notModified: true };
    }

    const content = new TextDecoder("utf-8", { fatal: false }).decode(await fs.readBytes(realPath));
    return { ...result, content, lineCount: countLines(content) };
  }

  async function readImage(params: WorkspaceReadImageParams): Promise<WorkspaceReadImageResult> {
    const requestedPath = firstNonEmptyString([params.path, params.filePath, params.localPath]);
    if (!requestedPath) {
      throw workspaceError("missing_image_path", "The request must include an image path.");
    }
    const hasCwd = Boolean(firstNonEmptyString([params.cwd, params.currentWorkingDirectory]));
    const cwd = hasCwd ? await resolveCwd(params) : null;
    const absolute = fs.isAbsolute(requestedPath)
      ? fs.resolve(cwd ?? "/", requestedPath)
      : fs.resolve(cwd ?? "/", requestedPath);
    const realPath = await fs.realpath(absolute);
    if (!realPath) throw workspaceError("image_not_found", "The image file no longer exists on this Mac.");

    if (cwd) {
      const realRoot = await fs.realpath(cwd);
      if (realRoot && !isPathInside(realPath, realRoot)) {
        const allowed = await Promise.all(imageRoots.map((root) => fs.realpath(root)));
        if (!allowed.some((root) => root && isPathInside(realPath, root))) {
          throw workspaceError("image_path_not_allowed", "Only images from the workspace or Codex cache can be viewed.");
        }
      }
    }

    const stat = await fs.stat(realPath);
    if (!stat || !stat.isFile) throw workspaceError("image_not_found", "The path is not an image file.");
    const maxPixelDimension = normalizePreviewPixelDimension(params);
    if (stat.size > MAX_IMAGE_READ_BYTES && !maxPixelDimension) {
      throw workspaceError(
        "image_too_large",
        "This image is too large to send to the phone. Open it on the Mac or move a smaller preview into the workspace.",
      );
    }

    const header = await fs.readHeader(realPath, 512);
    const mimeType = extensionMimeType(realPath) ?? sniffImageMimeType(header);
    if (!mimeType) {
      throw workspaceError("unsupported_image_type", "This file type cannot be previewed on the phone.");
    }

    const result: WorkspaceReadImageResult = {
      path: realPath,
      fileName: basename(realPath),
      mimeType,
      byteLength: stat.size,
      mtimeMs: stat.mtimeMs,
    };
    if (maxPixelDimension) result.previewMaxPixelDimension = maxPixelDimension;
    if (params.includeContent === false || params.metadataOnly === true) return result;

    const knownMtime = Number(params.ifNoneMatchMtimeMs ?? params.knownMtimeMs);
    if (Number.isFinite(knownMtime) && knownMtime > 0 && knownMtime === stat.mtimeMs) {
      return { ...result, notModified: true };
    }

    let data = await fs.readBytes(realPath);
    if (maxPixelDimension && options.shrinkImage && mimeType !== "image/svg+xml") {
      data = await options.shrinkImage(data, maxPixelDimension);
    }
    const limit = maxPixelDimension || mimeType === "image/svg+xml" ? MAX_IMAGE_READ_BYTES : MAX_IMAGE_READ_BYTES;
    if (data.length > limit) {
      throw workspaceError(
        "image_too_large",
        "This image is too large to send to the phone. Open it on the Mac or move a smaller preview into the workspace.",
      );
    }
    return { ...result, dataByteLength: data.length, dataBase64: bytesToBase64(data) };
  }

  return { readFile, readImage, toBase64: bytesToBase64 };
}

export const WORKSPACE_READ_METHODS = ["workspace/readFile", "workspace/readImage"] as const;

/** Checkpoint and revert methods need the repo root, not a bound working directory. */
export const WORKSPACE_CHECKPOINT_METHODS = [
  "workspace/checkpointCapture",
  "workspace/checkpointCopy",
  "workspace/checkpointDiff",
  "workspace/checkpointRestorePreview",
  "workspace/checkpointRestoreApply",
] as const;

export const WORKSPACE_REVERT_METHODS = [
  "workspace/revertPatchPreview",
  "workspace/revertPatchApply",
  "workspace/revertPatchBatchPreview",
  "workspace/revertPatchBatchApply",
] as const;
