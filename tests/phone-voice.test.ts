// Voice clip validation, as the phone sees it before asking the Mac.

import { expect, test } from "nsh/test";
import {
  formatClipDuration,
  prepareVoiceClip,
  voiceButtonState,
  voiceClipLabel,
  voiceFailureMessage,
  voiceMimeTypeFor,
  voiceTranscribeParams,
} from "../src/ui/phone-voice";

/** A 24 kHz mono 16-bit WAV holding `frames` samples. */
function wav(frames: number, sampleRate = 24_000, channels = 1): Uint8Array {
  const byteRate = sampleRate * channels * 2;
  const dataSize = frames * channels * 2;
  const bytes = new Uint8Array(44 + dataSize);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) bytes[offset + index] = text.charCodeAt(index);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataSize, true);
  return bytes;
}

test("a WAV clip is measured from its own header", () => {
  const result = prepareVoiceClip({ name: "memo.wav", bytes: wav(24_000) });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.clip.mimeType).toBe("audio/wav");
  expect(result.clip.durationMs).toBe(1_000);
  expect(result.clip.byteCount).toBe(48_044);
  expect(voiceClipLabel(result.clip)).toBe("memo.wav · 0:01 · 47 KB");
});

test("a clip that is too long is refused here, not on the Mac", () => {
  const result = prepareVoiceClip({ name: "long.wav", bytes: wav(24_000 * 151) });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.errorCode).toBe("duration_too_long");
  expect(result.message).toBe("Voice messages are limited to 150 seconds.");
});

test("a 16 kHz WAV is refused because the bridge only accepts 24 kHz mono", () => {
  const result = prepareVoiceClip({ name: "quiet.wav", bytes: wav(24_000, 16_000) });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.errorCode).toBe("invalid_audio");
  expect(result.message).toBe("Record the clip as 24 kHz mono WAV.");
});

test("the media type or the file name can identify the container", () => {
  expect(voiceMimeTypeFor("audio/x-wav")).toBe("audio/wav");
  expect(voiceMimeTypeFor("audio/m4a")).toBe("audio/mp4");
  expect(voiceMimeTypeFor("/tmp/take.M4A")).toBe("audio/mp4");
  expect(voiceMimeTypeFor("audio/ogg")).toBe(null);
  const named = prepareVoiceClip({ name: "take.wav", mimeType: "application/octet-stream", bytes: wav(24_000) });
  expect(named.ok).toBe(true);
});

test("an empty or oversized clip never reaches the wire", () => {
  const empty = prepareVoiceClip({ name: "empty.wav", bytes: new Uint8Array(0) });
  expect(empty.ok).toBe(false);
  if (!empty.ok) expect(empty.errorCode).toBe("missing_audio");
  const huge = prepareVoiceClip({ name: "huge.wav", bytes: new Uint8Array(10 * 1024 * 1024 + 1) });
  expect(huge.ok).toBe(false);
  if (!huge.ok) expect(huge.errorCode).toBe("audio_too_large");
});

test("the transcribe params carry the real duration and 24 kHz", () => {
  const result = prepareVoiceClip({ name: "memo.wav", bytes: wav(24_000 * 3) });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(voiceTranscribeParams(result.clip, "AAAA")).toEqual({
    mimeType: "audio/wav",
    audioBase64: "AAAA",
    sampleRateHz: 24_000,
    durationMs: 3_000,
  } as never);
});

test("the clip clock and the button state match what the composer shows", () => {
  expect(formatClipDuration(65_400)).toBe("1:05");
  expect(formatClipDuration(0)).toBe("0:00");
  expect(voiceButtonState("idle", true)).toEqual({ label: "Load a clip first", disabled: true, busy: false });
  expect(voiceButtonState("ready", true)).toEqual({ label: "Transcribe clip", disabled: false, busy: false });
  expect(voiceButtonState("ready", false).label).toBe("Reconnect for voice transcription");
  expect(voiceButtonState("transcribing", true)).toEqual({
    label: "Transcribing…",
    disabled: true,
    busy: true,
  });
});

test("provider failures read as sentences, not error codes", () => {
  expect(voiceFailureMessage("auth_rejected", "fallback")).toContain("expired");
  expect(voiceFailureMessage("duration_too_long", "fallback")).toContain("150 seconds");
  expect(voiceFailureMessage("something_else", "fallback")).toBe("fallback");
});
