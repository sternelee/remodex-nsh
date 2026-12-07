// Voice clips on the phone role.
//
// The iPhone app records with AVAudioRecorder and streams the clip to the Mac,
// which uploads it to ChatGPT with the user's own login. nsh has no microphone
// API, so this module takes a clip the user picked or pasted instead and does
// the same validation the Swift preflight does before asking the Mac: the Mac
// only re-checks the container, so a wrong duration here is rejected there.

import { readAudioLayout } from "../bridge/voice";
import type { JsonObject } from "../core/json";

/** The provider's hard limits, mirrored so bad clips never reach the Mac. */
export const VOICE_MAX_DURATION_MS = 150_000;
export const VOICE_MAX_BYTES = 10 * 1024 * 1024;
/** The bridge rejects a claim that drifts more than this from the real header. */
export const VOICE_DURATION_DRIFT_MS = 2_000;

export type VoicePhase = "idle" | "ready" | "transcribing" | "done" | "failed";

export type VoiceMimeType = "audio/wav" | "audio/mp4";

export interface VoiceClip {
  fileName: string;
  mimeType: VoiceMimeType;
  byteCount: number;
  durationMs: number;
}

export type VoiceClipResult =
  | { ok: true; clip: VoiceClip }
  | { ok: false; errorCode: string; message: string };

/** Maps a picker's media type or file name onto a container the bridge accepts. */
export function voiceMimeTypeFor(nameOrType: string): VoiceMimeType | null {
  const value = nameOrType.trim().toLowerCase();
  if (!value) return null;
  if (value === "audio/wav" || value === "audio/x-wav" || value === "audio/wave") return "audio/wav";
  if (value === "audio/mp4" || value === "audio/m4a" || value === "audio/x-m4a") return "audio/mp4";
  // Some pickers only give a file name.
  const base = value.split(/[?#]/)[0] ?? value;
  if (base.endsWith(".wav")) return "audio/wav";
  if (base.endsWith(".m4a") || base.endsWith(".mp4")) return "audio/mp4";
  return null;
}

/**
 * Validates a picked clip and computes the duration from its header, so the
 * request carries a real `durationMs` instead of a guess.
 */
export function prepareVoiceClip(input: {
  name?: string | null;
  mimeType?: string | null;
  bytes: Uint8Array;
}): VoiceClipResult {
  const bytes = input.bytes;
  if (!bytes.length) {
    return { ok: false, errorCode: "missing_audio", message: "That clip has no audio in it." };
  }
  if (bytes.length > VOICE_MAX_BYTES) {
    return {
      ok: false,
      errorCode: "audio_too_large",
      message: "Voice messages are limited to 10 MB.",
    };
  }
  const named = voiceMimeTypeFor(input.mimeType ?? "") ?? voiceMimeTypeFor(input.name ?? "");
  const layout = readAudioLayout(bytes);
  const mimeType = named ?? (layout ? (layout.container === "wav" ? "audio/wav" : "audio/mp4") : null);
  if (!mimeType) {
    return {
      ok: false,
      errorCode: "unsupported_mime_type",
      message: "Voice transcription supports WAV or M4A audio.",
    };
  }
  // The layout reader enforces the WAV shape the bridge demands (mono, 24 kHz);
  // it returns null for a WAV that does not match, which is the same rejection
  // the Mac would send back.
  if (!layout) {
    return {
      ok: false,
      errorCode: "invalid_audio",
      message:
        mimeType === "audio/wav"
          ? "Record the clip as 24 kHz mono WAV."
          : "That M4A clip has no readable duration.",
    };
  }
  if (layout.durationMs <= 0) {
    return { ok: false, errorCode: "invalid_duration", message: "That clip has no recorded audio." };
  }
  if (layout.durationMs > VOICE_MAX_DURATION_MS) {
    return {
      ok: false,
      errorCode: "duration_too_long",
      message: "Voice messages are limited to 150 seconds.",
    };
  }
  return {
    ok: true,
    clip: {
      fileName: (input.name ?? "").trim() || (mimeType === "audio/wav" ? "clip.wav" : "clip.m4a"),
      mimeType,
      byteCount: bytes.length,
      durationMs: layout.durationMs,
    },
  };
}

/** The `voice/transcribe` params the Swift client sends, for a prepared clip. */
export function voiceTranscribeParams(clip: VoiceClip, audioBase64: string): JsonObject {
  return {
    mimeType: clip.mimeType,
    audioBase64,
    sampleRateHz: 24_000,
    durationMs: clip.durationMs,
  };
}

/** `1:05` — how a recorder shows the clip it is holding. */
export function formatClipDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

/** The one-line summary under the clip: `clip.m4a · 0:07 · 41 KB`. */
export function voiceClipLabel(clip: VoiceClip): string {
  const kilobytes = Math.max(1, Math.round(clip.byteCount / 1024));
  return `${clip.fileName} · ${formatClipDuration(clip.durationMs)} · ${kilobytes} KB`;
}

/**
 * What the mic button shows. The phone never records here, so `Transcribe` is
 * disabled until a clip is loaded and the Mac is reachable.
 */
export function voiceButtonState(
  phase: VoicePhase,
  connected: boolean
): { label: string; disabled: boolean; busy: boolean } {
  if (phase === "transcribing") return { label: "Transcribing…", disabled: true, busy: true };
  if (!connected) return { label: "Reconnect for voice transcription", disabled: true, busy: false };
  if (phase === "ready") return { label: "Transcribe clip", disabled: false, busy: false };
  return { label: "Load a clip first", disabled: true, busy: false };
}

/** Readable text for the error codes `voice/transcribe` returns. */
export function voiceFailureMessage(errorCode: string, fallback: string): string {
  switch (errorCode) {
    case "not_authenticated":
      return "Sign in with ChatGPT on the Mac before using voice transcription.";
    case "not_chatgpt":
      return "Voice transcription needs a ChatGPT account on the Mac.";
    case "auth_unavailable":
      return "The Mac could not read its ChatGPT login. Is the bridge running?";
    case "auth_rejected":
      return "The Mac's ChatGPT login expired. Sign in again there.";
    case "duration_too_long":
      return "Voice messages are limited to 150 seconds.";
    case "audio_too_large":
      return "Voice messages are limited to 10 MB.";
    case "transcription_failed":
      return "ChatGPT could not transcribe that clip.";
    case "transcription_network_error":
      return "The Mac could not reach ChatGPT to transcribe that clip.";
    case "transcription_timeout":
      return "Transcription timed out. Try a shorter clip.";
    case "update_required":
      return "Update the Remodex bridge to use voice transcription.";
    default:
      return fallback;
  }
}
