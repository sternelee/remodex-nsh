// Opening images the turn touched: which paths are images, and how the bridge's
// downscaled preview reads.

import { expect, test } from "nsh/test";
import {
  IMAGE_PREVIEW_MAX_PIXEL_DIMENSION,
  fileExtension,
  fileName,
  imageMimeTypeFromPath,
  imagePreviewCaption,
  imagePreviewFrom,
  imagePreviewMemo,
  isImagePath,
  previewFallbackNotice,
  previewKind,
} from "../src/ui/phone-images";

test("an image preview turns base64 into a data URL and keeps its metadata", () => {
  const preview = imagePreviewFrom(
    {
      path: "/repo/assets/photo.png",
      fileName: "photo.png",
      mimeType: "image/png",
      byteLength: 245_760,
      mtimeMs: 1_700_000_000_000,
      previewMaxPixelDimension: IMAGE_PREVIEW_MAX_PIXEL_DIMENSION,
      dataBase64: "iVBORw0KGgo=",
    } as never,
    "/repo/assets/photo.png"
  );
  expect(preview?.dataUrl).toBe("data:image/png;base64,iVBORw0KGgo=");
  expect(imagePreviewCaption(preview!)).toBe("photo.png · 240 KB · 1600 px preview");
  expect(imagePreviewMemo(preview!)).toEqual({
    ifByteLength: 245_760,
    ifMtimeMs: 1_700_000_000_000,
    ifPreviewMaxPixelDimension: 1_600,
  });

  // A Mac that already sends a full data URL is left alone.
  const ready = imagePreviewFrom(
    { path: "/repo/a.png", dataBase64: "data:image/png;base64,AAAA" } as never,
    "/repo/a.png"
  );
  expect(ready?.dataUrl).toBe("data:image/png;base64,AAAA");

  // An unchanged image carries no payload but still reads as a preview.
  const unchanged = imagePreviewFrom(
    { path: "/repo/a.png", notModified: true, byteLength: 10, mtimeMs: 3 } as never,
    "/repo/a.png"
  );
  expect(unchanged?.notModified).toBe(true);
  expect(unchanged?.dataUrl).toBe("");
  expect(imagePreviewCaption(unchanged!)).toBe("a.png · unchanged on the Mac");

  // No payload and no "unchanged" is not a preview.
  expect(imagePreviewFrom({ path: "/repo/a.png" } as never, "/repo/a.png")).toBe(null);
  expect(imagePreviewFrom(null, "/repo/a.png")).toBe(null);

  // A missing mime type falls back to the extension.
  const guessed = imagePreviewFrom({ path: "/repo/shot.webp", dataBase64: "AAAA" } as never, "/repo/shot.webp");
  expect(guessed?.dataUrl).toBe("data:image/webp;base64,AAAA");
  expect(guessed?.previewMaxPixelDimension).toBe(null);
  expect(guessed?.byteLength).toBe(0);
});

test("sizes read in KB and MB", () => {
  const big = imagePreviewFrom(
    { path: "/repo/big.jpg", byteLength: 3_145_728, dataBase64: "AAAA" } as never,
    "/repo/big.jpg"
  );
  expect(imagePreviewCaption(big!)).toBe("big.jpg · 3.0 MB");
  const small = imagePreviewFrom(
    { path: "/repo/tiny.gif", byteLength: 800, dataBase64: "AAAA" } as never,
    "/repo/tiny.gif"
  );
  expect(imagePreviewCaption(small!)).toBe("tiny.gif · 800 bytes");
});

test("paths decide between an image, text, and not a file at all", () => {
  expect(previewKind("/repo/assets/photo.png")).toBe("image");
  expect(previewKind("./a/b/photo.JPEG")).toBe("image");
  expect(previewKind("../assets/icon.webp")).toBe("image");
  expect(previewKind("/repo/src/main.ts")).toBe("text");
  expect(previewKind("README.md")).toBe("text");
  expect(previewKind("/repo/Makefile")).toBe("text");
  // SVG is an image extension in the original's resolver, not a text one.
  expect(previewKind("/repo/shots/diagram.svg")).toBe("image");
  // A dot-com path with a slash is a URL, not a file.
  expect(previewKind("github.com/a/b")).toBe("none");
  expect(previewKind("")).toBe("none");
  expect(previewKind("#heading")).toBe("none");
  expect(previewKind("two\nlines.png")).toBe("none");

  expect(isImagePath("/repo/a.png")).toBe(true);
  expect(isImagePath("/repo/a.ts")).toBe(false);
  expect(fileExtension("/repo/a.TS?x=1#L2")).toBe("ts");
  expect(fileName("/repo/a.TS?x=1")).toBe("a.TS");
  expect(previewFallbackNotice("/repo/a.ts")).toBe("That path is a text file — opening it as text.");
  expect(previewFallbackNotice("hash")).toBe("That path is not a file this phone can preview.");
});

test("mime types guess from the extension", () => {
  expect(imageMimeTypeFromPath("a.jpg")).toBe("image/jpeg");
  expect(imageMimeTypeFromPath("a.jpeg")).toBe("image/jpeg");
  expect(imageMimeTypeFromPath("a.gif")).toBe("image/gif");
  expect(imageMimeTypeFromPath("a.webp")).toBe("image/webp");
  expect(imageMimeTypeFromPath("a.heic")).toBe("image/heic");
  expect(imageMimeTypeFromPath("a.heif")).toBe("image/heif");
  expect(imageMimeTypeFromPath("a.svg")).toBe("image/svg+xml");
  expect(imageMimeTypeFromPath("a.unknown")).toBe("image/png");
});
