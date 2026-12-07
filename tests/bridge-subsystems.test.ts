import { expect, test } from "nsh/test";
import {
  ATLAS_HEIGHT,
  ATLAS_WIDTH,
  createPetOperations,
  displayNameFromSlug,
  mergeCustomAvatars,
  petFolderNameFromId,
  readPngDimensions,
  readSpritesheetDimensions,
  readWebpDimensions,
  type CustomAvatar,
  type PetFileSystem,
} from "../src/bridge/pet";
import {
  createVoiceOperations,
  readM4aLayout,
  readWavLayout,
  VOICE_WAV_MIME_TYPE,
} from "../src/bridge/voice";
import {
  createPushCompletionDedupe,
  createPushNotificationTracker,
  createPushServiceClient,
  createNotificationsHandler,
  normalizePreviewText,
  pushDedupeCollapseId,
  type PushHttpPost,
} from "../src/bridge/push";
import {
  createOpencodeRuntime,
  flattenModels,
  isOpencodeThreadId,
  parseModelId,
  sessionToThread,
  toOpencodeSessionId,
  toOpencodeThreadId,
} from "../src/bridge/opencode";
import { createHandoffOperations, projectRelativePath } from "../src/bridge/handoff";
import type { JsonValue } from "../src/core/json";

// ---------- fixtures ----------

function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(64);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
  const write = (offset: number, value: number) => {
    bytes[offset] = (value >> 24) & 0xff;
    bytes[offset + 1] = (value >> 16) & 0xff;
    bytes[offset + 2] = (value >> 8) & 0xff;
    bytes[offset + 3] = value & 0xff;
  };
  write(16, width);
  write(20, height);
  return bytes;
}

function webpVp8xHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(40);
  const ascii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) bytes[offset + index] = text.charCodeAt(index);
  };
  ascii(0, "RIFF");
  ascii(8, "WEBP");
  ascii(12, "VP8X");
  const sizeBytes = [10, 0, 0, 0];
  bytes.set(sizeBytes, 16);
  const w = width - 1;
  const h = height - 1;
  bytes[24] = w & 0xff;
  bytes[25] = (w >> 8) & 0xff;
  bytes[26] = (w >> 16) & 0xff;
  bytes[27] = h & 0xff;
  bytes[28] = (h >> 8) & 0xff;
  bytes[29] = (h >> 16) & 0xff;
  return bytes;
}

interface FakeEntry {
  kind: "file" | "directory";
  text?: string;
  bytes?: Uint8Array;
}

function fakePetFs(tree: Record<string, FakeEntry>): PetFileSystem {
  return {
    async readdir(path) {
      const prefix = `${path}/`;
      const names = new Set<string>();
      for (const key of Object.keys(tree)) {
        if (!key.startsWith(prefix)) continue;
        names.add(key.slice(prefix.length).split("/")[0]!);
      }
      return [...names];
    },
    async stat(path) {
      const entry = tree[path];
      if (!entry) return null;
      return {
        isFile: entry.kind === "file",
        isDirectory: entry.kind === "directory",
        byteLength: entry.bytes?.length ?? entry.text?.length ?? 0,
      };
    },
    async readBytes(path) {
      const entry = tree[path];
      if (!entry) throw new Error("ENOENT");
      return entry.bytes ?? new Uint8Array();
    },
    async readHeader(path) {
      return tree[path]?.bytes ?? new Uint8Array();
    },
    async readText(path) {
      const entry = tree[path];
      return entry && entry.kind === "file" ? entry.text ?? null : null;
    },
  };
}

const CODEX_HOME = "/Users/test/.codex";

function petTree(options: { displayName?: string; width?: number; height?: number } = {}) {
  const width = options.width ?? ATLAS_WIDTH;
  const height = options.height ?? ATLAS_HEIGHT;
  return {
    [`${CODEX_HOME}/pets`]: { kind: "directory" as const },
    [`${CODEX_HOME}/pets/sprout`]: { kind: "directory" as const },
    [`${CODEX_HOME}/pets/sprout/pet.json`]: {
      kind: "file" as const,
      text: JSON.stringify({ displayName: options.displayName ?? "Sprout", description: "A leafy friend.", spritesheet: "spritesheet.png" }),
    },
    [`${CODEX_HOME}/pets/sprout/spritesheet.png`]: { kind: "file" as const, bytes: pngHeader(width, height) },
    [`${CODEX_HOME}/pets/broken`]: { kind: "directory" as const },
    [`${CODEX_HOME}/pets/broken/pet.json`]: { kind: "file" as const, text: "{not json" },
    [`${CODEX_HOME}/avatars`]: { kind: "directory" as const },
    [`${CODEX_HOME}/avatars/anchor`]: { kind: "directory" as const },
    [`${CODEX_HOME}/avatars/anchor/avatar.json`]: { kind: "file" as const, text: "{}" },
    [`${CODEX_HOME}/avatars/anchor/spritesheet.webp`]: { kind: "file" as const, bytes: webpVp8xHeader(ATLAS_WIDTH, ATLAS_HEIGHT) },
  };
}

// ---------- pet ----------

test("reads PNG and WebP atlas dimensions", () => {
  expect(readPngDimensions(pngHeader(1536, 1872))).toEqual({ width: 1536, height: 1872 });
  expect(readWebpDimensions(webpVp8xHeader(1536, 1872))).toEqual({ width: 1536, height: 1872 });
  expect(readSpritesheetDimensions(new Uint8Array(8))).toBe(null);
});

test("rejects pet ids that escape the pets directory", () => {
  expect(petFolderNameFromId("custom:sprout")).toBe("sprout");
  expect(petFolderNameFromId("sprout")).toBe("sprout");
  for (const bad of ["", "..", ".", "/etc", "a/b", "a\\b", 42]) {
    let code = "";
    try {
      petFolderNameFromId(bad as unknown);
    } catch (error) {
      code = (error as { errorCode: string }).errorCode;
    }
    expect(code).toBe("pet_id_invalid");
  }
});

test("lists pets and avatars, reporting broken folders separately", async () => {
  const pet = createPetOperations({ fs: fakePetFs(petTree()), codexHome: CODEX_HOME });
  const list = await pet.list({});
  expect(list.pets.length).toBe(1);
  expect(list.avatars.length).toBe(1);
  expect(list.pets[0]!.id).toBe("custom:sprout");
  expect(list.pets[0]!.displayName).toBe("Sprout");
  expect(list.pets[0]!.spritesheetDataUrl).toBe(null);
  expect(list.avatars[0]!.spritesheetMimeType).toBe("image/webp");
  expect(list.errors.length).toBe(1);
  expect(list.errors[0]!.folderName).toBe("broken");
  expect(list.errors[0]!.errorCode).toBe("pet_manifest_invalid");
});

test("read returns a data URL and rejects wrong dimensions", async () => {
  const pet = createPetOperations({ fs: fakePetFs(petTree()), codexHome: CODEX_HOME });
  const avatar = await pet.read({ id: "custom:sprout" });
  expect(avatar.spritesheetDataUrl!.startsWith("data:image/png;base64,")).toBe(true);

  const wrong = createPetOperations({
    fs: fakePetFs(petTree({ width: 1024, height: 1024 })),
    codexHome: CODEX_HOME,
  });
  let code = "";
  try {
    await wrong.read({ id: "sprout" });
  } catch (error) {
    code = (error as { errorCode: string }).errorCode;
  }
  expect(code).toBe("pet_spritesheet_dimensions_invalid");
});

test("pet list prefers a pet over an avatar sharing an id", () => {
  const pet: CustomAvatar = { id: "custom:x", folderName: "x", kind: "pet", displayName: "B", description: "", spritesheetPath: null, spritesheetMimeType: null, spritesheetByteLength: null, spritesheetDataUrl: null };
  const avatar: CustomAvatar = { ...pet, kind: "avatar", displayName: "A" };
  const merged = mergeCustomAvatars([avatar, pet]);
  expect(merged.length).toBe(1);
  expect(merged[0]!.kind).toBe("pet");
  expect(displayNameFromSlug("sleepy-fox")).toBe("Sleepy Fox");
});

// ---------- voice ----------

function wavBytes(durationMs: number): Uint8Array {
  const sampleRate = 24000;
  const byteRateValue = sampleRate * 2;
  const bytes = new Uint8Array(44 + Math.round((durationMs / 1000) * byteRateValue));
  const ascii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) bytes[offset + index] = text.charCodeAt(index);
  };
  ascii(0, "RIFF");
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  bytes.set([16, 0, 0, 0], 16);
  bytes[20] = 1;
  bytes[22] = 1;
  bytes.set([0xc0, 0x5d, 0, 0], 24);
  const byteRate = byteRateValue;
  bytes.set([byteRate & 0xff, (byteRate >> 8) & 0xff, (byteRate >> 16) & 0xff, (byteRate >> 24) & 0xff], 28);
  ascii(36, "data");
  const dataSize = Math.round((durationMs / 1000) * byteRate);
  bytes.set([dataSize & 0xff, (dataSize >> 8) & 0xff, 0, 0], 40);
  return bytes;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

test("parses WAV layout and rejects non-24k headers", () => {
  const layout = readWavLayout(wavBytes(1000));
  expect(layout?.container).toBe("wav");
  expect(Math.abs((layout?.durationMs ?? 0) - 1000) < 5).toBe(true);
  const wrongRate = wavBytes(1000).slice();
  wrongRate.set([0x44, 0xac, 0, 0], 24);
  expect(readWavLayout(wrongRate)).toBe(null);
});

test("voice/transcribe validates audio before calling the provider", async () => {
  let providerCalls = 0;
  const voice = createVoiceOperations({
    now: () => 1000,
    readAuth: async () => ({ authMethod: "chatgpt", token: "token" }),
    postTranscription: async () => {
      providerCalls += 1;
      return { status: 200, body: { text: "hello from audio" } };
    },
  });
  const result = await voice.transcribe({
    mimeType: VOICE_WAV_MIME_TYPE,
    sampleRateHz: 24000,
    durationMs: 1000,
    audioBase64: base64(wavBytes(1000)),
  });
  expect(result.text).toBe("hello from audio");
  expect(providerCalls).toBe(1);

  const cases: Array<[Record<string, unknown>, string]> = [
    [{ mimeType: "audio/ogg" }, "unsupported_mime_type"],
    [{ sampleRateHz: 16000 }, "unsupported_sample_rate"],
    [{ durationMs: 0 }, "invalid_duration"],
    [{ durationMs: 151_000 }, "duration_too_long"],
    [{ audioBase64: "" }, "missing_audio"],
  ];
  for (const [patch, code] of cases) {
    let actual = "";
    try {
      await voice.transcribe({
        mimeType: VOICE_WAV_MIME_TYPE,
        sampleRateHz: 24000,
        durationMs: 1000,
        audioBase64: base64(wavBytes(1000)),
        ...patch,
      });
    } catch (error) {
      actual = (error as { errorCode: string }).errorCode;
    }
    expect(actual).toBe(code);
  }
});

test("voice reports auth problems with the source error codes", async () => {
  const unauthenticated = createVoiceOperations({
    now: () => 0,
    readAuth: async () => null,
    postTranscription: async () => ({ status: 200, body: { text: "x" } }),
  });
  let code = "";
  try {
    await unauthenticated.transcribe({
      mimeType: VOICE_WAV_MIME_TYPE,
      sampleRateHz: 24000,
      durationMs: 1000,
      audioBase64: base64(wavBytes(1000)),
    });
  } catch (error) {
    code = (error as { errorCode: string }).errorCode;
  }
  expect(code).toBe("not_authenticated");

  const rejected = createVoiceOperations({
    now: () => 0,
    readAuth: async () => ({ authMethod: "apikey", token: "t" }),
    postTranscription: async () => ({ status: 200, body: { text: "x" } }),
  });
  try {
    code = "";
    await rejected.transcribe({
      mimeType: VOICE_WAV_MIME_TYPE,
      sampleRateHz: 24000,
      durationMs: 1000,
      audioBase64: base64(wavBytes(1000)),
    });
  } catch (error) {
    code = (error as { errorCode: string }).errorCode;
  }
  expect(code).toBe("not_chatgpt");
});

test("M4A detection tolerates non-mvhd payloads", () => {
  expect(readM4aLayout(new Uint8Array(16))).toBe(null);
  const bytes = new Uint8Array(80);
  bytes.set([0x66, 0x74, 0x79, 0x70], 4);
  expect(readM4aLayout(bytes)).toBe(null);
});

// ---------- push ----------

test("push service client registers and reports failures", async () => {
  const calls: string[] = [];
  const post: PushHttpPost = async (url: string, payload: unknown) => {
    calls.push(url);
    const body = payload as Record<string, unknown>;
    if (body.deviceToken === "bad") {
      const denied: JsonValue = { error: "unauthorized" };
      return { status: 403, body: denied };
    }
    const accepted: JsonValue = { ok: true, pushEnabled: true };
    return { status: 200, body: accepted };
  };
  const client = createPushServiceClient({
    relayUrl: "https://relay.example.com/",
    sessionId: "s1",
    notificationSecret: "secret",
    post,
  });
  expect(client.hasConfiguredBaseUrl).toBe(true);
  expect(await client.registerDevice({ deviceToken: "abc", alertsEnabled: true, apnsEnvironment: "production" })).toEqual({
    ok: true,
    pushEnabled: true,
  });
  expect(calls[0]).toBe("https://relay.example.com/v1/push/session/register-device");

  let message = "";
  try {
    await client.registerDevice({ deviceToken: "bad", alertsEnabled: true, apnsEnvironment: "production" });
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toBe("unauthorized");
});

test("push dedupe only commits after delivery and expires receipts", () => {
  let now = 1_000;
  const dedupe = createPushCompletionDedupe({ now: () => now, ttlMs: 500 });
  expect(dedupe.beginNotification("key")).toBe(true);
  expect(dedupe.beginNotification("key")).toBe(false);
  expect(dedupe.hasSuccessfulNotification("key")).toBe(false);
  dedupe.commitNotification("key");
  expect(dedupe.hasSuccessfulNotification("key")).toBe(true);
  now = 2_000;
  expect(dedupe.hasSuccessfulNotification("key")).toBe(false);
});

test("tracker pushes once per finished turn and never leaks reply text", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const tracker = createPushNotificationTracker({
    sessionId: "s1",
    now: () => 5_000,
    pushServiceClient: {
      hasConfiguredBaseUrl: true,
      async registerDevice() {
        return { ok: true };
      },
      async notifyCompletion(params) {
        sent.push({ ...params });
        return { ok: true };
      },
    },
  });

  tracker.handleOutbound(JSON.stringify({ method: "thread/name/updated", params: { threadId: "t1", title: "  Fix   the   bug " } }));
  tracker.handleOutbound(JSON.stringify({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn1" } } }));
  expect(tracker.liveRunCount()).toBe(1);

  tracker.handleOutbound(
    JSON.stringify({ method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "completed" } } })
  );
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  expect(sent.length).toBe(1);
  expect(sent[0]!.title).toBe("Fix the bug");
  expect(sent[0]!.body).toBe("Response ready");
  expect(sent[0]!.result).toBe("completed");
  expect(sent[0]!.dedupeKey).toBe(JSON.stringify(["s1", JSON.stringify(["t1", "turn:turn1"])]));
  expect(JSON.stringify(sent[0]!).includes("Fix the bug")).toBe(true);
  expect(tracker.liveRunCount()).toBe(0);
});

test("a started thread names the push before any rename arrives", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const tracker = createPushNotificationTracker({
    sessionId: "s2",
    now: () => 0,
    pushServiceClient: {
      hasConfiguredBaseUrl: true,
      async registerDevice() {
        return { ok: true };
      },
      async notifyCompletion(params) {
        sent.push({ ...params });
        return { ok: true };
      },
    },
  });
  // `thread/started` carries the row under `thread`; the title must be picked up
  // from there, not only from a top-level `title` field.
  tracker.handleOutbound(
    JSON.stringify({ method: "thread/started", params: { thread: { id: "t7", title: "Release notes" } } })
  );
  tracker.handleOutbound(JSON.stringify({ method: "turn/started", params: { threadId: "t7", turn: { id: "turn7" } } }));
  tracker.handleOutbound(
    JSON.stringify({ method: "turn/completed", params: { threadId: "t7", turn: { id: "turn7", status: "completed" } } })
  );
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(sent.length).toBe(1);
  expect(sent[0]!.title).toBe("Release notes");

  // A rename answered by the bridge (`thread/name/set` result) names it too.
  tracker.handleOutbound(
    JSON.stringify({
      method: "thread/name/updated",
      params: { threadId: "t8" },
      result: { thread: { id: "t8", name: "Nightly build" } },
    })
  );
  tracker.handleOutbound(JSON.stringify({ method: "turn/started", params: { threadId: "t8", turn: { id: "turn8" } } }));
  tracker.handleOutbound(
    JSON.stringify({ method: "turn/completed", params: { threadId: "t8", turn: { id: "turn8", status: "completed" } } })
  );
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(sent.length).toBe(2);
  expect(sent[1]!.title).toBe("Nightly build");
});

test("tracker reports failures with the failure message", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const tracker = createPushNotificationTracker({
    sessionId: "s1",
    now: () => 0,
    pushServiceClient: {
      hasConfiguredBaseUrl: true,
      async registerDevice() {
        return { ok: true };
      },
      async notifyCompletion(params) {
        sent.push({ ...params });
        return { ok: true };
      },
    },
  });
  tracker.handleOutbound(
    JSON.stringify({
      method: "turn/failed",
      params: { threadId: "t2", turn: { id: "turn9" }, error: { message: "Model refused" } },
    })
  );
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(sent.length).toBe(1);
  expect(sent[0]!.result).toBe("failed");
  expect(sent[0]!.title).toBe("New Thread");
});

test("notifications handler requires a device token when push is configured", async () => {
  const handler = createNotificationsHandler({
    pushServiceClient: createPushServiceClient({
      relayUrl: "https://relay.example.com",
      sessionId: "s1",
      notificationSecret: "secret",
      post: async () => ({ status: 200, body: { ok: true, pushEnabled: true } }),
    }),
  });
  const missing = await handler({ params: {} }).catch((error: unknown) => ({ errorCode: (error as { errorCode: string }).errorCode }));
  expect((missing as { errorCode: string }).errorCode).toBe("missing_device_token");
  const registered = await handler({ params: { deviceToken: "abc", alertsEnabled: true } });
  expect(registered.ok).toBe(true);
  expect(registered.completionPushEnabled).toBe(true);
  expect(registered.apnsEnvironment).toBe("production");

  const skippedHandler = createNotificationsHandler({
    pushServiceClient: createPushServiceClient({
      relayUrl: "",
      sessionId: "s1",
      notificationSecret: "secret",
      post: async () => ({ status: 200, body: {} }),
    }),
  });
  expect(await skippedHandler({ params: {} })).toEqual({ ok: false, skipped: true, completionPushEnabled: false });
});

test("push preview and collapse id are stable", () => {
  expect(normalizePreviewText("  a \n\n b  ")).toBe("a b");
  expect(normalizePreviewText("x".repeat(200)).length).toBe(160);
  expect(pushDedupeCollapseId("k")).toBe(pushDedupeCollapseId("k"));
  expect(pushDedupeCollapseId("k").length).toBe(64);
});

// ---------- opencode ----------

test("opencode thread ids and model ids round-trip", () => {
  expect(isOpencodeThreadId("opencode:ses_1")).toBe(true);
  expect(isOpencodeThreadId("thr_1")).toBe(false);
  expect(toOpencodeSessionId("opencode:ses_1")).toBe("ses_1");
  expect(toOpencodeThreadId("ses_1")).toBe("opencode:ses_1");
  expect(parseModelId("anthropic/claude")).toEqual({ providerId: "anthropic", modelId: "claude" });
  expect(parseModelId("claude")).toBe(null);
});

test("opencode flattens provider catalogs and sessions", () => {
  const models = flattenModels({
    providers: [
      { id: "anthropic", models: { sonnet: { id: "sonnet", name: "Sonnet" } } },
      { id: "openai", models: { gpt: { name: "GPT" } } },
    ],
  });
  expect(models.map((model) => model.id)).toEqual(["anthropic/sonnet", "openai/gpt"]);

  const thread = sessionToThread({ id: "ses_1", title: "Fix it", directory: "/repo", time: { created: 10, updated: 20 } });
  expect(thread?.id).toBe("opencode:ses_1");
  expect(thread?.runtime).toBe("opencode");
  expect(thread?.updatedAt).toBe(20);
});

test("opencode runtime lazily starts the server and posts prompts", async () => {
  const requests: Array<{ url: string; method: string }> = [];
  let starts = 0;
  const runtime = createOpencodeRuntime({
    startServer: async () => {
      starts += 1;
      return { baseUrl: "http://127.0.0.1:4096", close: () => undefined };
    },
    request: async (input: { url: string; method: "GET" | "POST" }) => {
      requests.push({ url: input.url, method: input.method });
      let body: JsonValue = {};
      if (input.url.endsWith("/config/providers")) body = { providers: [{ id: "p", models: { m: { id: "m" } } }] };
      else if (input.url.endsWith("/session")) body = [{ id: "ses_1", title: "T", time: { updated: 1 } }];
      else if (input.url.endsWith("/message") && input.method === "POST") body = { info: { id: "msg_9" } };
      else if (input.url.endsWith("/message")) body = [{ info: { role: "user" }, parts: [{ type: "text", text: "hi" }] }];
      return { status: 200, body };
    },
  });

  expect((await runtime.listModels()).length).toBe(1);
  const threads = await runtime.listThreads();
  expect(threads[0]!.id).toBe("opencode:ses_1");
  const thread = await runtime.readThread("opencode:ses_1");
  expect((thread.turns as unknown[]).length).toBe(1);
  const turn = await runtime.startTurn("opencode:ses_1", "do it", "p/m");
  expect(turn.turnId).toBe("msg_9");
  expect(starts).toBe(1);

  let code = "";
  try {
    await runtime.startTurn("opencode:ses_1", "   ");
  } catch (error) {
    code = (error as { errorCode: string }).errorCode;
  }
  expect(code).toBe("missing_prompt");
});

// ---------- handoff ----------

test("handoff refuses a dirty destination and moves a clean patch", async () => {
  const writes: Record<string, string> = {};
  const copies: Array<[string, string]> = [];
  let dirtyTarget = false;
  const operations = createHandoffOperations({
    tempRoot: "/tmp/handoff",
    now: () => 1,
    git: async (args, cwd) => {
      if (args[0] === "rev-parse") return { code: 0, stdout: "/repo\n", stderr: "" };
      if (args[0] === "status") {
        const scope = args.at(-1) ?? "";
        if (scope === "pkg") return { code: 0, stdout: " M pkg/a.ts\n?? pkg/new.ts\n", stderr: "" };
        void cwd;
        return { code: 0, stdout: dirtyTarget ? " M pkg2/b.ts\n" : "", stderr: "" };
      }
      if (args[0] === "diff" && args[1] === "--binary") return { code: 0, stdout: "diff --git a/pkg/a.ts b/pkg/a.ts\n", stderr: "" };
      if (args[0] === "diff") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "apply") return { code: 0, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    files: {
      async isDirectory(path) {
        return path === "/repo" || path === "/repo/pkg" || path === "/repo/pkg2";
      },
      async write(path, bytes) {
        writes[path] = bytes;
      },
      async remove() {
        return undefined;
      },
      async readDir() {
        return [];
      },
      async copy(source, target) {
        copies.push([source, target]);
      },
      async mkdir() {
        return undefined;
      },
    },
  });

  const moved = await operations.transfer({ cwd: "/repo/pkg", targetPath: "/repo/pkg2" });
  expect(moved.success).toBe(true);
  expect(moved.transferredChanges).toBe(true);
  expect(Object.keys(writes).length).toBe(1);
  expect(copies.length).toBe(1);

  dirtyTarget = true;
  let code = "";
  try {
    await operations.transfer({ cwd: "/repo/pkg", targetPath: "/repo/pkg2" });
  } catch (error) {
    code = (error as { errorCode: string }).errorCode;
  }
  expect(code).toBe("handoff_target_dirty");

  let missing = "";
  try {
    await operations.transfer({ cwd: "/repo/pkg" });
  } catch (error) {
    missing = (error as { errorCode: string }).errorCode;
  }
  expect(missing).toBe("missing_handoff_target");
  expect(projectRelativePath("/repo/pkg", "/repo")).toBe("pkg");
  expect(projectRelativePath("/repo", "/repo")).toBe(".");
});
