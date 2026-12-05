// Voice transcription (`voice/*`).
//
// The phone records a short clip and streams it here; the Mac uploads it to
// ChatGPT with the user's own login. Validation happens locally so bad audio
// never reaches the provider, and every failure carries the same error codes the
// Swift client already understands.

import type { JsonObject, JsonValue } from "../core/json";
import { asObject } from "../core/json";

export const CHATGPT_TRANSCRIPTIONS_URL = "https://chatgpt.com/backend-api/transcribe";
export const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
export const MAX_DURATION_SECONDS = 150;
export const DEFAULT_TRANSCRIPTION_TIMEOUT_MS = 175_000;
export const MAX_DURATION_DRIFT_MS = 2_000;
export const AUTH_CACHE_TTL_MS = 60_000;
export const VOICE_WAV_MIME_TYPE = "audio/wav";
export const VOICE_M4A_MIME_TYPE = "audio/mp4";
export const VOICE_AUDIO_FORMATS = ["wav", "m4a"] as const;
export const VOICE_REQUIRED_SAMPLE_RATE_HZ = 24_000;
export const VOICE_METHODS = ["voice/prewarm", "voice/transcribe", "voice/resolveAuth"];

export class VoiceError extends Error {
  readonly errorCode: string;
  readonly userMessage: string;
  readonly data?: JsonObject;
  constructor(errorCode: string, userMessage: string, data?: JsonObject) {
    super(userMessage);
    this.errorCode = errorCode;
    this.userMessage = userMessage;
    if (data) this.data = data;
  }
}

function voiceError(errorCode: string, userMessage: string, data?: JsonObject): VoiceError {
  return new VoiceError(errorCode, userMessage, data);
}

export interface AudioLayout {
  container: "wav" | "m4a";
  durationMs: number;
}

/** WAV header check: PCM, mono, 24 kHz, within the length the phone claims. */
export function readWavLayout(bytes: Uint8Array): AudioLayout | null {
  if (bytes.length < 44) return null;
  const tag = (offset: number) => String.fromCharCode(...bytes.slice(offset, offset + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let byteRate = 0;
  let dataSize = 0;
  let sawFormat = false;
  while (offset + 8 <= bytes.length) {
    const chunk = tag(offset);
    const size =
      bytes[offset + 4]! | (bytes[offset + 5]! << 8) | (bytes[offset + 6]! << 16) | (bytes[offset + 7]! << 24);
    const payload = offset + 8;
    if (chunk === "fmt " && payload + 16 <= bytes.length) {
      sawFormat = true;
      channels = bytes[payload + 2]! | (bytes[payload + 3]! << 8);
      sampleRate =
        bytes[payload + 4]! |
        (bytes[payload + 5]! << 8) |
        (bytes[payload + 6]! << 16) |
        (bytes[payload + 7]! << 24);
      byteRate =
        bytes[payload + 8]! |
        (bytes[payload + 9]! << 8) |
        (bytes[payload + 10]! << 16) |
        (bytes[payload + 11]! << 24);
    }
    if (chunk === "data") {
      dataSize = Math.min(size, bytes.length - payload);
      break;
    }
    offset = payload + size + (size % 2);
  }
  if (!sawFormat || channels !== 1 || sampleRate !== VOICE_REQUIRED_SAMPLE_RATE_HZ || byteRate <= 0) return null;
  return { container: "wav", durationMs: Math.round((dataSize / byteRate) * 1000) };
}

/** M4A header check: read the `mvhd` box duration and time scale. */
export function readM4aLayout(bytes: Uint8Array): AudioLayout | null {
  const ascii = String.fromCharCode(...bytes.slice(0, Math.min(bytes.length, 64)));
  if (!ascii.includes("ftyp")) return null;
  const index = ascii.indexOf("mvhd", 40);
  const searchFrom = index >= 0 ? index : 0;
  const marker = searchFrom >= 0 ? searchFrom : 0;
  const at = index >= 0 ? index + 4 : bytes.length;
  if (at + 16 > bytes.length) return null;
  const version = bytes[at]!;
  if (version === 0) {
    const timescale = (bytes[at + 12]! << 24) | (bytes[at + 13]! << 16) | (bytes[at + 14]! << 8) | bytes[at + 15]!;
    const duration =
      ((bytes[at + 16]! << 24) | (bytes[at + 17]! << 16) | (bytes[at + 18]! << 8) | bytes[at + 19]!) >>> 0;
    if (timescale <= 0) return null;
    return { container: "m4a", durationMs: Math.round((duration / timescale) * 1000) };
  }
  if (marker + 40 > bytes.length) return null;
  return null;
}

export function readAudioLayout(bytes: Uint8Array): AudioLayout | null {
  return readWavLayout(bytes) ?? readM4aLayout(bytes);
}

export function decodeBase64Audio(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const binary = atob(value.trim());
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

export interface VoiceAuth {
  token: string;
  authMethod: string;
}

export interface TranscriptionResponse {
  status: number;
  body: JsonValue;
}

export interface VoiceOperations {
  prewarm(): Promise<JsonObject>;
  transcribe(params: JsonObject): Promise<JsonObject>;
  resolveAuth(): Promise<JsonObject>;
}

export function createVoiceOperations(options: {
  now: () => number;
  readAuth: (params: { refreshToken: boolean }) => Promise<{
    authMethod?: unknown;
    token?: unknown;
    accessToken?: unknown;
  } | null>;
  postTranscription: (request: {
    url: string;
    token: string;
    bytes: Uint8Array;
    mimeType: string;
    fileName: string;
  }) => Promise<TranscriptionResponse>;
  timeoutMs?: number;
}): VoiceOperations {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TRANSCRIPTION_TIMEOUT_MS;
  let cachedAuth: { auth: VoiceAuth; expiresAt: number } | null = null;

  async function readChatGptAuth(refreshToken: boolean): Promise<VoiceAuth> {
    if (!refreshToken && cachedAuth && cachedAuth.expiresAt > options.now()) return cachedAuth.auth;
    let status: { authMethod?: unknown; token?: unknown; accessToken?: unknown } | null;
    try {
      status = await options.readAuth({ refreshToken });
    } catch {
      throw voiceError(
        "auth_unavailable",
        "Could not read ChatGPT auth from the Mac runtime. Is the bridge running?"
      );
    }
    const token =
      status && typeof status.token === "string" && status.token.trim()
        ? status.token.trim()
        : status && typeof status.accessToken === "string" && status.accessToken.trim()
          ? status.accessToken.trim()
          : "";
    if (!token) {
      throw voiceError("not_authenticated", "Sign in with ChatGPT before using voice transcription.");
    }
    const authMethod = status && typeof status.authMethod === "string" ? status.authMethod : "";
    const normalizedMethod = authMethod.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
    if (!normalizedMethod.includes("chatgpt")) {
      throw voiceError("not_chatgpt", "Voice transcription requires a ChatGPT account.");
    }
    const auth = { token, authMethod };
    cachedAuth = { auth, expiresAt: options.now() + AUTH_CACHE_TTL_MS };
    return auth;
  }

  function validate(params: JsonObject): { bytes: Uint8Array; mimeType: string; durationMs: number } {
    const mimeType = typeof params.mimeType === "string" ? params.mimeType.trim().toLowerCase() : "";
    if (mimeType !== VOICE_WAV_MIME_TYPE && mimeType !== VOICE_M4A_MIME_TYPE) {
      throw voiceError("unsupported_mime_type", "Only WAV or M4A audio is supported for voice transcription.");
    }
    const sampleRate = typeof params.sampleRateHz === "number" ? params.sampleRateHz : Number(params.sampleRateHz);
    if (sampleRate !== VOICE_REQUIRED_SAMPLE_RATE_HZ) {
      throw voiceError("unsupported_sample_rate", "Voice transcription requires 24 kHz mono WAV audio.");
    }
    const durationMs = typeof params.durationMs === "number" ? params.durationMs : Number(params.durationMs);
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      throw voiceError("invalid_duration", "The recorded audio duration is invalid.");
    }
    if (durationMs > MAX_DURATION_SECONDS * 1000) {
      throw voiceError("duration_too_long", `Voice messages are limited to ${MAX_DURATION_SECONDS} seconds.`);
    }
    const bytes = decodeBase64Audio(params.audioBase64 ?? params.audio);
    if (!bytes || bytes.length === 0) {
      throw voiceError("missing_audio", "The voice request did not include audio.");
    }
    if (bytes.length > MAX_AUDIO_BYTES) {
      throw voiceError("audio_too_large", "Voice messages are limited to 10 MB.");
    }
    const layout = readAudioLayout(bytes);
    if (layout && layout.durationMs > durationMs + MAX_DURATION_DRIFT_MS) {
      throw voiceError(
        "duration_mismatch",
        "The recorded audio duration did not match the voice request."
      );
    }
    return { bytes, mimeType, durationMs };
  }

  return {
    async prewarm() {
      return { ok: true, formats: [...VOICE_AUDIO_FORMATS] };
    },
    async transcribe(params) {
      const audio = validate(params);
      const auth = await readChatGptAuth(false);
      const fileName = audio.mimeType === VOICE_WAV_MIME_TYPE ? "voice.wav" : "voice.m4a";
      let response: TranscriptionResponse;
      try {
        response = await options.postTranscription({
          url: CHATGPT_TRANSCRIPTIONS_URL,
          token: auth.token,
          bytes: audio.bytes,
          mimeType: audio.mimeType,
          fileName,
        });
      } catch {
        throw voiceError(
          "transcription_network_error",
          "Voice transcription could not reach the provider."
        );
      }
      if (response.status === 401 || response.status === 403) {
        const retryAuth = await readChatGptAuth(true);
        try {
          response = await options.postTranscription({
            url: CHATGPT_TRANSCRIPTIONS_URL,
            token: retryAuth.token,
            bytes: audio.bytes,
            mimeType: audio.mimeType,
            fileName,
          });
        } catch {
          throw voiceError(
            "transcription_network_error",
            "Voice transcription could not reach the provider."
          );
        }
      }
      if (response.status < 200 || response.status >= 300) {
        if (response.status === 401 || response.status === 403) {
          throw voiceError("auth_rejected", "Your ChatGPT login has expired. Sign in again.");
        }
        throw voiceError(
          "transcription_failed",
          `Voice transcription failed with provider status ${response.status}.`,
          { provider: "chatgpt", status: response.status }
        );
      }
      const body = asObject(response.body) ?? {};
      const text =
        (typeof body.text === "string" && body.text.trim()) ||
        (typeof body.transcript === "string" && body.transcript.trim()) ||
        "";
      if (!text) {
        throw voiceError("transcription_invalid_response", "The transcription response did not include any text.");
      }
      return { text };
    },
    async resolveAuth() {
      throw voiceError(
        "update_required",
        "Update Remodex on your iPhone to use voice transcription through the bridge."
      );
    },
  };
}

export const voiceTimeoutMs = (value: unknown): number => {
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.min(numeric, DEFAULT_TRANSCRIPTION_TIMEOUT_MS) : DEFAULT_TRANSCRIPTION_TIMEOUT_MS;
};
