// Custom Codex pets and avatars (`pet/*`).
//
// A pet is a spritesheet folder under `${codexHome}/pets` (manifest `pet.json`);
// avatars live under `${codexHome}/avatars` (manifest `avatar.json`). The phone
// renders the atlas itself, so this handler only validates the files and returns
// metadata plus an optional data URL.

import type { JsonObject, JsonValue } from "../core/json";
import { isPathInside, joinPath, resolvePath } from "../core/paths";

export const ATLAS_WIDTH = 1536;
export const ATLAS_HEIGHT = 1872;
export const MAX_SPRITESHEET_BYTES = 16 * 1024 * 1024;
export const DEFAULT_SPRITESHEET_FILE_NAME = "spritesheet.webp";
export const PET_MANIFEST_FILE_NAME = "pet.json";
export const AVATAR_MANIFEST_FILE_NAME = "avatar.json";
export const IMAGE_MIME_TYPES_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".webp": "image/webp",
};
export const PET_METHODS = ["pet/list", "custom-avatars", "pet/read", "custom-avatar/read"];

/** Injected filesystem: only what validating a spritesheet needs. */
export interface PetFileSystem {
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<{ isFile: boolean; isDirectory: boolean; byteLength: number } | null>;
  readBytes(path: string): Promise<Uint8Array>;
  readHeader(path: string, maxBytes: number): Promise<Uint8Array>;
  readText(path: string): Promise<string | null>;
}

export interface CustomAvatar {
  id: string;
  folderName: string;
  kind: "pet" | "avatar";
  displayName: string;
  description: string;
  spritesheetPath: string | null;
  spritesheetMimeType: string | null;
  spritesheetByteLength: number | null;
  spritesheetDataUrl: string | null;
}

export interface PetDirectoryError {
  folderName: string;
  kind: "pet" | "avatar";
  message: string;
  errorCode: string;
}

export interface CustomAvatarList {
  avatarDirectory: string;
  petDirectory: string;
  avatars: CustomAvatar[];
  pets: CustomAvatar[];
  errors: PetDirectoryError[];
}

export class PetError extends Error {
  readonly errorCode: string;
  readonly userMessage: string;
  constructor(errorCode: string, userMessage: string) {
    super(userMessage);
    this.errorCode = errorCode;
    this.userMessage = userMessage;
  }
}

function petError(errorCode: string, userMessage: string): PetError {
  return new PetError(errorCode, userMessage);
}

export function petFolderNameFromId(rawValue: unknown): string {
  if (typeof rawValue !== "string") throw petError("pet_id_invalid", "A pet id is required.");
  const trimmed = rawValue.trim().startsWith("custom:") ? rawValue.trim().slice(7) : rawValue.trim();
  if (!trimmed) throw petError("pet_id_invalid", "A pet id is required.");
  if (trimmed === "." || trimmed === "..") throw petError("pet_id_invalid", "The selected pet id is invalid.");
  if (trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("/")) {
    throw petError("pet_id_invalid", "The selected pet id is invalid.");
  }
  return trimmed;
}

export function displayNameFromSlug(slug: string): string {
  return slug
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/** PNG: width/height live in the IHDR chunk at byte 16. */
export function readPngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  const read = (offset: number) =>
    ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
  return { width: read(16), height: read(20) };
}

/** WebP: VP8X / VP8L / lossy VP8 carry the dimensions in three different shapes. */
export function readWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 30) return null;
  if (String.fromCharCode(...bytes.slice(0, 4)) !== "RIFF") return null;
  if (String.fromCharCode(...bytes.slice(8, 12)) !== "WEBP") return null;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunk = String.fromCharCode(...bytes.slice(offset, offset + 4));
    const size = bytes[offset + 4]! | (bytes[offset + 5]! << 8) | (bytes[offset + 6]! << 16) | (bytes[offset + 7]! << 24);
    const payload = offset + 8;
    if (chunk === "VP8X" && payload + 10 <= bytes.length) {
      const width = 1 + (bytes[payload + 4]! | (bytes[payload + 5]! << 8) | (bytes[payload + 6]! << 16));
      const height = 1 + (bytes[payload + 7]! | (bytes[payload + 8]! << 8) | (bytes[payload + 9]! << 16));
      return { width, height };
    }
    if (chunk === "VP8L" && payload + 5 <= bytes.length) {
      if (bytes[payload] !== 0x2f) return null;
      const bits =
        ((bytes[payload + 1]! |
          (bytes[payload + 2]! << 8) |
          (bytes[payload + 3]! << 16) |
          (bytes[payload + 4]! << 24)) >>> 0);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8 " && payload + 10 <= bytes.length) {
      if (bytes[payload + 3] !== 0x9d || bytes[payload + 4] !== 0x01 || bytes[payload + 5] !== 0x2a) return null;
      const width = (bytes[payload + 6]! | (bytes[payload + 7]! << 8)) & 0x3fff;
      const height = (bytes[payload + 8]! | (bytes[payload + 9]! << 8)) & 0x3fff;
      return { width, height };
    }
    offset = payload + size + (size % 2);
  }
  return null;
}

export function readSpritesheetDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  return readPngDimensions(bytes) ?? readWebpDimensions(bytes);
}

export function extensionMimeType(path: string): string | null {
  const match = /\.(\w+)$/.exec(path);
  if (!match) return null;
  return IMAGE_MIME_TYPES_BY_EXTENSION[`.${match[1]!.toLowerCase()}`] ?? null;
}

export function toDataUrl(mimeType: string, bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:${mimeType};base64,${btoa(binary)}`;
}

export async function readCustomAvatar(
  fs: PetFileSystem,
  directory: string,
  folderName: string,
  kind: "pet" | "avatar",
  options: { includeData?: boolean } = {}
): Promise<CustomAvatar> {
  const folderPath = joinPath(directory, folderName);
  const manifestName = kind === "pet" ? PET_MANIFEST_FILE_NAME : AVATAR_MANIFEST_FILE_NAME;
  const manifestPath = joinPath(folderPath, manifestName);
  const manifestText = await fs.readText(manifestPath).catch(() => null);
  if (manifestText === null) throw petError("pet_manifest_unreadable", `Could not read ${manifestName}.`);
  let manifest: JsonObject;
  try {
    const parsed = JSON.parse(manifestText) as JsonValue;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    manifest = parsed as JsonObject;
  } catch {
    throw petError("pet_manifest_invalid", `${manifestName} must contain a JSON object.`);
  }

  const rawSpritesheet =
    typeof manifest.spritesheet === "string" && manifest.spritesheet.trim()
      ? manifest.spritesheet.trim()
      : DEFAULT_SPRITESHEET_FILE_NAME;
  const spritesheetPath = resolvePath(folderPath, rawSpritesheet);
  if (!isPathInside(folderPath, spritesheetPath) || rawSpritesheet.startsWith("/")) {
    throw petError("pet_spritesheet_path_invalid", "The spritesheet must live inside the pet folder.");
  }

  const includeData = options.includeData !== false;
  const displayName =
    (typeof manifest.displayName === "string" && manifest.displayName.trim()) ||
    (typeof manifest.name === "string" && manifest.name.trim()) ||
    displayNameFromSlug(folderName);
  const description =
    (typeof manifest.description === "string" && manifest.description.trim()) ||
    (kind === "pet" ? "A custom Codex pet." : "A custom Codex avatar.");

  const mimeType = extensionMimeType(spritesheetPath);
  if (!mimeType) {
    throw petError("pet_spritesheet_type_invalid", "Pet spritesheets must be PNG or WebP files.");
  }
  const info = await fs.stat(spritesheetPath);
  if (!info || !info.isFile) {
    throw petError("pet_spritesheet_missing", "The pet spritesheet file does not exist.");
  }
  if (info.byteLength > MAX_SPRITESHEET_BYTES) {
    throw petError("pet_spritesheet_too_large", "Pet spritesheets must be 16 MB or smaller.");
  }
  const header = await fs.readHeader(spritesheetPath, 64 * 1024);
  const dimensions = readSpritesheetDimensions(header);
  if (!dimensions || dimensions.width !== ATLAS_WIDTH || dimensions.height !== ATLAS_HEIGHT) {
    throw petError(
      "pet_spritesheet_dimensions_invalid",
      `Pet spritesheets must be exactly ${ATLAS_WIDTH}x${ATLAS_HEIGHT} pixels.`
    );
  }

  const avatar: CustomAvatar = {
    id: `custom:${folderName}`,
    folderName,
    kind,
    displayName,
    description,
    spritesheetPath,
    spritesheetMimeType: mimeType,
    spritesheetByteLength: info.byteLength,
    spritesheetDataUrl: null,
  };
  if (includeData) {
    avatar.spritesheetDataUrl = toDataUrl(mimeType, await fs.readBytes(spritesheetPath));
  }
  return avatar;
}

export function mergeCustomAvatars(entries: CustomAvatar[]): CustomAvatar[] {
  const byId = new Map<string, CustomAvatar>();
  for (const entry of entries) {
    const existing = byId.get(entry.id);
    if (!existing || entry.kind === "pet") byId.set(entry.id, entry);
  }
  return [...byId.values()].sort((left, right) => left.displayName.localeCompare(right.displayName));
}

export interface PetOperations {
  list(params?: JsonObject): Promise<CustomAvatarList>;
  read(params: JsonObject): Promise<CustomAvatar>;
}

export function createPetOperations(options: {
  fs: PetFileSystem;
  codexHome: string;
}): PetOperations {
  const petDirectory = joinPath(options.codexHome, "pets");
  const avatarDirectory = joinPath(options.codexHome, "avatars");

  async function listDirectory(directory: string, kind: "pet" | "avatar", errors: PetDirectoryError[]) {
    const folders = await options.fs.readdir(directory).catch(() => [] as string[]);
    const result: CustomAvatar[] = [];
    for (const folderName of folders.sort()) {
      if (folderName.startsWith(".")) continue;
      const info = await options.fs.stat(joinPath(directory, folderName)).catch(() => null);
      if (!info || !info.isDirectory) continue;
      try {
        result.push(await readCustomAvatar(options.fs, directory, folderName, kind, { includeData: false }));
      } catch (error) {
        const known = error as PetError;
        errors.push({
          folderName,
          kind,
          message: known.userMessage ?? "Unable to load this pet.",
          errorCode: known.errorCode ?? "invalid_pet",
        });
      }
    }
    return result;
  }

  return {
    async list(params) {
      const errors: PetDirectoryError[] = [];
      const pets = await listDirectory(petDirectory, "pet", errors);
      const avatars = await listDirectory(avatarDirectory, "avatar", errors);
      const includeData = params ? params.includeData === true : false;
      if (includeData) {
        for (const entry of [...pets, ...avatars]) {
          if (!entry.spritesheetPath || !entry.spritesheetMimeType) continue;
          const bytes = await options.fs.readBytes(entry.spritesheetPath).catch(() => null);
          if (bytes) entry.spritesheetDataUrl = toDataUrl(entry.spritesheetMimeType, bytes);
        }
      }
      return {
        avatarDirectory,
        petDirectory,
        avatars,
        pets,
        errors,
      };
    },
    async read(params) {
      const folderName = petFolderNameFromId(params.id ?? params.petId ?? params.avatarId);
      const kind = params.kind === "avatar" ? "avatar" : "pet";
      const directory = kind === "avatar" ? avatarDirectory : petDirectory;
      return readCustomAvatar(options.fs, directory, folderName, kind, {
        includeData: params.metadataOnly === true ? false : params.includeData !== false,
      });
    },
  };
}
