# Remodex (nsh rewrite)

A rewrite of [Remodex](../remodex-main) — the tool that lets an iPhone drive Codex running on a
Mac — on top of the **nsh** framework (a Rust runtime that runs TypeScript/TSX natively and
compiles to a QuickJS bytecode bundle).

The rewrite keeps the wire format **byte-for-byte compatible** with the shipping iPhone app and
relay, so the original phone app pairs with this bridge without changes.

Codex is the primary runtime. The same bridge also drives **OpenCode** and **Pi** through their own
CLIs, and all three kinds of task share one list on the phone.

```
iPhone role (nsh, this repo)  ──WSS──▶  relay (Rust)  ──WSS──▶  this bridge (nsh)  ──stdio JSONL──▶  codex app-server
                                                                                   ├─ HTTP ──▶  opencode serve
                                                                                   └─ stdio JSONL ──▶  pi --mode rpc
        end-to-end encrypted, relay only forwards opaque frames
```

## What is implemented

| Area | Files | Status |
| --- | --- | --- |
| **Rust core**: base64/hex, length-prefixed transcript, GCM nonce, SHA-256, HKDF-SHA256, AES-256-GCM, X25519, Ed25519 | `ext/remodex-native/src/lib.rs` | ✅ 8 `cargo test` + 7 parity tests |
| Binary framing (utf8/base64/hex, u32/u64 BE, length-prefixed) | `src/core/encoding.ts` | ✅ 5 tests |
| Timestamps, clock formatting, JSON helpers, path helpers | `src/core/time.ts`, `src/core/json.ts`, `src/core/paths.ts` | ✅ 16 tests |
| E2EE handshake (X25519 + HKDF-SHA256 + Ed25519 + AES-256-GCM) | `src/secure/protocol.ts`, `keys.ts`, `phone.ts`, `mac.ts` | ✅ 11 tests, verified against the real Node transport |
| Outbound replay buffer (seq, epoch, reset/gap frames) | `src/secure/replay.ts` | ✅ |
| Relay client (roles, close codes, backoff, queueing) | `src/relay/url.ts`, `client.ts`, `registration.ts`, `trusted-session.ts` | ✅ 11 tests |
| Codex app-server transport (launch plans, JSONL framing, fallbacks) | `src/codex/transport.ts` | ✅ 10 tests |
| JSON-RPC peer (ids, timeouts, pending map, server requests) | `src/codex/rpc.ts`, `app-server.ts` | ✅ |
| Phone routing: initialize compatibility gate, account status, runtime settings, `turn/start` ingress repair (Fast→`priority`, plan-mode alignment, `summary` fallback), forward everything else | `src/bridge/router.ts`, `account.ts`, `compat.ts`, `runtime-settings.ts` | ✅ 24 tests |
| Local git surface: status/diff/commit/push/pull/branches/log/stash/reset, managed worktrees, drafts via `codex exec`, PRs via `gh`, stacked actions | `src/bridge/git.ts`, `codex-exec.ts`, `local-handlers.ts` | ✅ 33 tests |
| Workspace reads (`workspace/readFile`, `readImage`) | `src/bridge/workspace.ts` | ✅ 6 tests |
| Project folder picker (`project/*`) and context-window usage from rollout JSONL | `src/bridge/project.ts`, `rollout.ts` | ✅ 14 tests |
| Bridge session (relay ⇄ E2EE ⇄ Codex, status heartbeat, payload budgeting, stored settings attached to every `thread/list`/`thread/read` row, fork provenance and worktree origin from the rollout head) | `src/bridge/session.ts`, `status.ts`, `relay-budget.ts`, `thread-meta.ts`, `desktop.ts` | ✅ 5 end-to-end tests |
| Desktop window (pairing, tasks, composer, settings, activity log) | `App.tsx`, `src/ui/*` | ✅ 5 App tests |
| **iPhone role**: phone handshake, `initialize`, task list/read, prompts, interrupt, account | `src/client/phone-session.ts`, `src/ui/phone-controller.ts` | ✅ 5 session + 12 controller tests |
| Rust relay server (WS routing, resolve, health, push endpoints) | `relay-server/` | ✅ 20 cargo tests + e2e |
| Phone thread model (event soup → ordered messages, plan, prompts, token usage, diffs) | `src/client/thread-model.ts` | ✅ 6 tests |
| Phone screens (search, kinds, plan, steer, settings, feed) | `src/ui/phone-views.ts`, `src/ui/phone-controller.ts` | ✅ 8 tests |
| Subsystems: pets, voice, push, OpenCode, handoff | `src/bridge/pet.ts`, `voice.ts`, `push.ts`, `opencode.ts`, `handoff.ts` | ✅ 19 tests |
| Pi runtime: JSON-lines RPC client, event translation, own thread registry, merged task list | `src/bridge/pi-rpc.ts`, `pi.ts` | ✅ 30 tests |
| Composer runtime parity: Fast mode sends `serviceTier: "priority"`, plan mode sends `collaborationMode: { mode: "plan", settings }`, neither appears when both are off | `src/ui/phone-controller.ts`, `src/client/phone-session.ts`, `App.tsx` | ✅ 2 tests (controller + App) |
| Phone actions: image attachments (`{type:"image", url}`), prompt answers and approvals as JSON-RPC results, queueing that drains on turn end, steer with `expectedTurnId` | `src/ui/phone-controller.ts`, `src/client/phone-session.ts` | ✅ 4 tests |
| Floating pet companion: draggable over the phone shell, parked inside the window, remembering its spot in `Storage`, and animating the atlas row that matches the open task | `src/ui/pet-view.tsx`, `src/ui/pet-atlas.ts` | ✅ 13 tests |
| Completion alerts: a turn that settles while another task is open becomes a system notification (no duplicate when the run fails) and counts on the app badge, cleared when that task is opened | `src/ui/phone-alerts.ts`, `App.tsx` | ✅ 8 tests |
| Bridge tool screen: git status/diff (DiffView)/log, pets, OpenCode models, voice transcription, push registration, shell start/stop, photo-library picker, bridge log | `App.tsx` | ✅ 2 UI tests |
| Shell on the Mac behind `terminal/start|write|stop|status`, output streamed as `remodex/terminal/output` | `src/bridge/terminal.ts` | ✅ 2 tests |
| In-process relay for tests and previews (4001/4002/4003 semantics) | `src/client/memory-relay.ts` | ✅ covered by the client tests |
| Phone role in the same window (Pair / Tasks grouped by project with automation badges and Fork / Archive / Rename actions / Tools / Account with usage limits, `model/list`-driven model, effort, Fast and access-mode pickers, fast + plan mode toggles (plan gated by `collaborationMode/list`), answer + approval controls, one-shot retry approval for `item/autoApprovalReview` denials, Compact, undo a turn's changes (`workspace/revertPatch*`), a goal card (start/pause/resume/clear, optional token budget, `thread/goal/*`), tapping a touched file to preview it (`workspace/readFile`, or `workspace/readImage` with a 1600 px preview, both with an unchanged-file memo), the turn Git toolbar (Initialize / Update / Commit / Push / Commit & Push / Commit, Push & PR / Create PR / Discard, gated by repo state, with `git/stackedAction/progress` phases), image data-URL attachment, @skill/@plugin mentions plus `fuzzyFileSearch` path completion, live per-task activity (`remodex/activity/subscribe` → "Running" / "Needs approval" / "Failed" on each row, resubscribed after a revision gap), live per-task activity badges from `remodex/activity/updated`, notification feed) | `App.tsx`, `src/ui/live-phone.ts`, `src/ui/phone-views.ts`, `src/ui/phone-models.ts`, `src/ui/phone-access.ts`, `src/ui/phone-usage.ts`, `src/ui/phone-mentions.ts`, `src/ui/phone-files.ts`, `src/ui/phone-revert.ts`, `src/ui/phone-file-preview.ts`, `src/ui/phone-images.ts`, `src/ui/phone-git.ts`, `src/ui/phone-goal.ts`, `src/ui/phone-guardian.ts`, `src/ui/phone-activity.ts`, `src/client/profile.ts` | ✅ 17 App tests |
| Phone Tools tab: git status/diff/branches/log/commit/pull/push, shell start/write/stop with streamed `remodex/terminal/output` and a live shell status line, a voice clip loaded from Files and validated here (`prepareVoiceClip`, then `voice/transcribe` with a 180 s budget), an animated Codex pet drawn from its 8×9 sprite atlas on a `<Canvas>` and reacting to the open task, an OpenCode model/effort picker that starts a task on the OpenCode runtime, a Pi model/thinking-level picker that starts a `pi:` task, and APNs registration — every call travels the E2EE channel to a bridge handler, and an unpaired phone says so instead of faking a reply | `App.tsx`, `src/ui/phone-voice.ts`, `src/ui/pet-atlas.ts`, `src/ui/pet-view.tsx`, `src/ui/phone-opencode.ts`, `src/ui/phone-pi.ts` | ✅ 8 voice + 9 pet + 6 OpenCode + 3 Pi + 8 alert tests + 2 App tests |
| `wss://` relay socket on every host (Rust tungstenite, non-blocking `poll(0)` read loop, TCP read timeout armed after the TLS handshake) with an `nsh` WebSocket fallback when the native crate is unavailable | `ext/remodex-native/src/lib.rs`, `src/relay/native-connector.ts`, `src/bridge/desktop.ts` | ✅ real-TLS Rust test |
| ChatGPT sign-in lifecycle: `account/status/read` reports `pending_login` while Codex is authenticating, `account/login/openOnMac` opens the real URL with `open` (`unsupported_platform` off macOS, `missing_auth_url` without one), `account/login/complete` forwards the call-back and clears the record, and the phone mirrors the login per Mac (reused until its deadline, call-back valid for ten minutes, `phodex://auth/gpt/callback` only) so a deep link resumes it | `src/bridge/pending-login.ts`, `src/ui/phone-login.ts`, `src/ui/phone-links.ts`, `App.tsx` | ✅ 16 tests |
| Thread/account/desktop actions answered on the Mac (`thread/archive|unarchive|fork|generateTitle|name/set|turns/list|search|goal/*`, `account/login/cancel|complete|logout|openOnMac`, `remodex/activity/*`, `desktop/preferences/*`, `desktop/wakeDisplay`) | `src/bridge/threads.ts` | ✅ 7 tests |
| LaunchAgent (`remodex up` equivalent): plist, install/uninstall/status | `src/bridge/launch-agent.ts` | ✅ 2 tests |
| Desktop-owned turns mirrored to the phone from rollout JSONL (shared history, no IPC) | `src/bridge/live-mirror.ts`, `src/bridge/history.ts` | ✅ 3 tests |
| Real host adapters (process/fs/websocket/fetch) with capability detection | `src/bridge/desktop.ts` | built + type-checked |

`nsh check` is clean, `nsh test` is **475 passed / 0 failed** across 53 files (52 under `tests/` plus `App.test.tsx`), `nsh build` emits a
JS + bytecode bundle, `cargo test` covers the Rust core and the relay server, and three harnesses
prove the moving parts against the original implementation and against each other:

| Harness | Command | Proves |
| --- | --- | --- |
| Interop | `node --experimental-strip-types tools/interop-harness.mjs` | handshake, envelopes, replay and reconnect against the original `secure-transport.js` |
| End-to-end | `node --experimental-strip-types tools/e2e-harness.mjs` | Rust relay + real sockets + real `codex app-server` + bridge + phone role |
| Rust | `cargo test` in `relay-server/` and `ext/remodex-native/` | relay wire protocol (20 tests) and wire core incl. real-TLS idle-read and round-trip tests (10 tests) |

## Coverage of the original project

Everything the original bridge exposes is either implemented here or listed below with the reason.

1. **Relay server** — rewritten in Rust (`relay-server/`, `remodex-relay` binary): Axum WebSocket
   `/relay/:sessionId`, role routing, Mac/phone replacement codes, Mac-absence grace, heartbeat,
   trusted-session resolve, pairing-code resolve, `/health`, plus the two APNs push endpoints. nsh
   cannot listen on a socket, so the relay is a plain Rust binary that nsh tests drive through a real
   socket (`tools/e2e-harness.mjs`).
2. **iPhone client** — the phone role in `src/client/` + `src/ui/phone-*`: pairing from the QR
   payload text (paste) or a signed trusted-session resolve, E2EE, reconnect, thread list and
   search, per-kind message rendering (`chat`, `thinking`, `toolActivity`, `fileChange`,
   `commandExecution`, `plan`, `userInputPrompt`, `approval`, `subagent`), streaming merges, plan
   steps, steering (`turn/steer` + `expectedTurnId`), interrupt, per-thread model/effort settings,
   answer and approval controls for server-initiated requests, image attachments as
   `{type:"image", url:"data:…"}`, queueing that drains when the running turn ends, a notification
   feed, and an account panel. It is a real client of the same protocol, not a mock.
3. **Desktop IPC handoff** — replaced by a file-transported handoff descriptor
   (`src/bridge/handoff.ts`): patch + untracked files are written to a temp root and applied with
   `git apply --3way`. Private macOS IPC ports are not something a sandboxed nsh module may open.
4. **APNs push** — implemented end to end (`src/bridge/push.ts`, `relay-server/src/push.rs`): device
   registration, completion dedupe (24h), preview clamping (160 chars), collapse ids, ES256 JWT and
   HTTP/2 delivery. Delivery stays *disabled* until `REMODEX_APNS_KEY_ID` / `REMODEX_APNS_TEAM_ID` /
   `REMODEX_APNS_PRIVATE_KEY` are configured, which is a deployment secret, not code.
5. **Voice** — `src/bridge/voice.ts`: 24 kHz mono WAV / M4A validation, duration and size limits,
   ChatGPT auth resolution through the Codex runtime, multipart upload with one refresh retry.
6. **Pets / custom avatars** — `src/bridge/pet.ts`: manifest discovery, PNG/WebP dimension
   validation (1536×1872), data URLs, deterministic error codes.
7. **OpenCode runtime** — `src/bridge/opencode.ts`: `opencode serve` lifecycle, `opencode:` thread
   ids, model catalogue, session listing, turn start. Requires the `opencode` binary to be installed.
8. **Pi runtime** — `src/bridge/pi-rpc.ts` speaks Pi's JSON-lines RPC (`pi --mode rpc
   --session-id …`), and `src/bridge/pi.ts` turns its events into the same items and turns Codex
   produces, so a `pi:` task shows up in the same list. The bridge keeps the cwd/title/model Pi
   itself forgets in `pi-threads.json`, and `thread/list` merges Pi rows with Codex rows by recency.
   Requires the `pi` CLI on the Mac; `remodex/pi/models` reads its catalogue from a short-lived child, so the picker fills in before the first task exists. Idle children are reaped, so at most four `pi` processes stay alive.

## Pi support

Pi ships no app-server, so the bridge cannot point at a runtime the way it does for Codex. It speaks
Pi's own JSON-lines RPC mode instead: `src/bridge/pi-rpc.ts` owns the child process and the
request/response frames, `src/bridge/pi.ts` owns threads, events and settlement. Details below are
taken from the Pi 1.7.0 CLI (`pi --mode rpc`) and the docs in `~/.pi-bolt/…/docs/rpc.md`.

**Starting a task.** The Tools tab has a Pi card: a working directory, a model from
`remodex/pi/models`, and a thinking level (`off`…`max`). "Start Pi task" sends
`thread/start { runtimeProvider: "pi", cwd, model, effort }`, and the bridge answers with a
`pi:<session>` row that lands in the same Tasks list as Codex and OpenCode tasks.

**One child per thread.** The first request on a thread runs
`pi --mode rpc --session-id <session> --name <title> [--model <modelId> --provider <provider>]` in
that thread's checkout. Every request carries an `id` and settles from the matching
`{"type":"response"}` frame, so a timeout, a dead child and Pi's own `{code, message}` errors all
reach the phone as `PiError` instead of a hang.

**Event mapping.** Pi's event stream is translated into the same notifications Codex produces:

| Pi event | Phone notification |
| --- | --- |
| `agent_start`, `turn_start`, `message_start` | `thread/status/changed { type: "active" }` |
| `message_update` → `text_start` / `text_delta` / `text_end` | `item/started`, `item/agentMessage/delta`, `item/completed` |
| `message_update` → `thinking_*` | `item/reasoning/textDelta` |
| `tool_execution_start` | `item/started` — `commandExecution` for shell tools, `fileChange` for edits, `toolCall` otherwise |
| `tool_execution_end` | `item/<kind>/outputDelta` and `item/completed` with the output, `exitCode` and `isError` |
| `turn_end` | `thread/tokenUsage/updated` |
| `agent_settled` | `turn/completed`, `turn/failed` or aborted |

**When a turn ends.** `agent_end` is not the end of a request — retries, context-overflow
recovery, compaction, steering and queued follow-ups can all follow it. The turn closes on
`agent_settled`. A run whose `stopReason` is `error` settles as `turn/failed` carrying Pi's
`errorMessage` (so alerts and APNs say what broke), and a retry that then succeeds clears the
failure. `prompt` answering `disposition: "handled"` means an extension consumed the message, so
no run will start: the turn closes immediately instead of spinning as active forever.

**Threads and history.** Pi knows its sessions only by id, so the bridge keeps what it showed the
phone — cwd, title, model, thinking level — in `pi-threads.json` (newest 100). `thread/list` merges
those rows with Codex rows by `updatedAt`, and `thread/read` rebuilds turns from Pi's own
`get_messages`. Sessions themselves stay in `~/.pi/agent/sessions`, which is what makes
`--session-id` resumable across bridge restarts.

**Limits.** A Pi extension that raises a dialog (`select`, `confirm`, `input`, `editor`) gets a
cancellation and a diagnostics line: the phone has no dialog surface, and a pending dialog would
block the run. Idle children are reaped once more than four threads are open; a streaming channel
is never reaped.

**Requirements.** The `pi` CLI on `PATH` on the Mac, and `pi` listed under
`capabilities.process.execute` in `nsh.json`. Without the binary, `thread/start` and
`remodex/pi/models` answer `pi_unavailable` naming the directory they tried.

## Verification performed

| Check | Command | Result |
| --- | --- | --- |
| nsh type check | `nsh check` | clean (Rust crate + TSX + types) |
| nsh test suite | `nsh test` | 475 passed / 0 failed, 53 files (repeated clean runs) |
| Bridge test files | `ls tests/bridge-*.test.ts` | activity projection + delivery, checkpoints, revert, handoff guard, thread meta, threads, workspace, router, session |
| Pi runtime | `nsh test tests/pi.test.ts tests/pi-rpc.test.ts tests/phone-pi.test.ts` | 30 passed: launch plan, JSON-lines framing, request settling, dialog cancellation, event→item mapping, settlement on `agent_settled`, failure and exit-code reporting, history, store cap, idle-child reaping |
| nsh bundle | `nsh build` | 738 KB JS + 1.9 MB bytecode |
| Rust wire core | `cargo test` in `ext/remodex-native` | 10 passed, including `wss_poll_returns_while_the_relay_is_idle` (real TLS server, fails if the read timeout is removed) and a `wss` send/echo round trip through the production `Socket` |
| Rust relay | `cargo test` in `relay-server` | 20 passed (4 lib + 16 wire) |
| Live activity pushes | `nsh test tests/bridge-activity.test.ts tests/phone-activity.test.ts` | 15 passed: projection, coalescing at 225 ms, urgent flush, revision gaps, resubscribe, badges |
| Byte-level interop with the shipping bridge | `node --experimental-strip-types tools/interop-harness.mjs` | passed |
| Live end-to-end | `node --experimental-strip-types tools/e2e-harness.mjs` | passed: Rust relay + real `codex app-server` + nsh bridge + phone, a **phone-driven shell** over the relay, trusted resolve, **bridge restart from the saved trusted map** |
| iOS simulator | `nsh run --target ios` | Rust crate + App.tsx + iOS host build, "iPhone 17 Pro Max connected" |

Not executable in this environment, and therefore not claimed as verified: APNs delivery (needs
`REMODEX_APNS_*` credentials and a real device token), camera capture (nsh has no camera API —
photo-library picking is wired and granted), StoreKit/widget surfaces, and a second physical
iPhone talking to a second physical Mac.

## Capabilities (why the window may show a preview)

`nsh.json` declares what the bridge may touch:

```json
{
  "schemes": ["phodex"],
  "capabilities": {
    "fs": { "read": ["${homeDir}", "${dataDir}"], "write": ["${homeDir}", "${dataDir}"] },
    "process": { "execute": ["codex", "git", "gh", "echo", "zsh", "sh", "opencode", "pi", "caffeinate", "open", "launchctl", "which"], "env": ["HOME", "PATH", "USERPROFILE", "SystemRoot"] },
    "network": { "hosts": ["relay.remodex.dev", "*.remodex.dev", "localhost", "127.0.0.1", "chatgpt.com"], "sockets": ["127.0.0.1:9001"] },
    "picker": true, "clipboard": true, "openUrl": true, "notifications": true
  }
}
```

### Where the code lives

| Layer | Language | Module |
| --- | --- | --- |
| Wire bytes, E2EE primitives | **Rust** (`ext/remodex-native`) | `Codec`, `Gateway`, `AeadKey`, `SecureSession` |
| Transports, protocol state machines, git/workspace, UI | nsh TSX | `src/**`, `App.tsx` |

The Rust crate is a first-class nsh module (`nsh.json` → `"dependencies"`), so its
declarations are generated into `.nsh/types/remodex-native.d.ts` and `App.tsx` imports it
directly. The desktop bridge installs the Rust backend (`setSecureBackend(rustBackend)`) at
startup, which means every application frame the bridge sends or receives is sealed with
Rust AES-256-GCM over Rust-derived HKDF keys. WebCrypto stays as the reference implementation
(headless tests and the Node interop harness), and `tests/secure-backend.test.ts` requires the
two backends to be byte-identical. Long-lived Ed25519 identity keys and X25519 agreement use
the host's WebCrypto because nsh exposes keys through that API; everything after the key
exchange is Rust.

Write access is granted for `${homeDir}` on purpose: `project/createDirectory`,
`project/createRootlessChatRoot` (`~/Documents/Codex`), managed worktrees
(`~/.remodex/worktrees`) and the LaunchAgent (`~/Library/LaunchAgents`) all live there, and the
LaunchAgent's `ProgramArguments` point at the nsh binary resolved with `which nsh`
(`resolveNshBinary`), not a hard-coded path.

`picker`, `clipboard` and `openUrl` are granted so "Attach from library", "Copy pairing payload"
and "Continue on desktop" work; without them the window still runs but those actions report why.

Trusted phones are written to `${dataDir}/trusted-phones.json` on every trust change, so a
restarted bridge accepts trusted reconnects: `tests/trusted-reconnect.test.ts` pairs against one
bridge, stops it, starts a second bridge from the saved store, and requires the phone to reach
`encrypted`.

`process`, `websocket` and `fetch` are **host** capabilities: absent under `nsh test` (headless) and
not exposed on every host (iOS ships the UI host without them). That is why the relay socket and the
trusted-session resolve go through the **Rust** core instead (`ext/remodex-native` `Socket`/`Http`,
bound by `src/relay/native-connector.ts`): one implementation that runs everywhere the Rust host
runs, including the iOS simulator. The host bindings stay as a fallback in `src/bridge/desktop.ts`.
Every host-dependent piece is injected (`RelayConnector`, `CodexSpawn`,
`HttpPost`, `GitRunner`, `WorkspaceFileSystem`, `ProjectFileSystem`, `RolloutFileSystem`,
`ExecSpawner`) and tests use fakes. `codex` covers both `codex app-server` and the
`codex exec` draft helper; `gh` is used only for `git/createPullRequest`. The UI detects a missing
capability at startup and falls back to a labelled preview instead of crashing.

State lives in `${dataDir}` (`~/Library/Application Support/<bundle>` or `~/.remodex`):

| File | Contents |
| --- | --- |
| `settings.json` | relay URL, session id, display name, workspace |
| `device-identity.json` | Ed25519 identity (public key + private key, JWK `d`/`x`) |
| `trusted-phones.json` | phone device id → identity public key |
| `thread-runtime-settings.json` | per-thread model/effort/service tier |

## Run it

```sh
nsh run                 # desktop window (macOS AppKit)
nsh run --target ios    # iOS Simulator host (verified: builds + connects)
nsh run --target web

nsh test                # 475 tests, headless, no capabilities needed
(cd ext/remodex-native && cargo test)   # 10 Rust tests for the wire core
(cd relay-server && cargo test)         # 20 Rust tests for the relay + push service
cargo run --manifest-path relay-server/Cargo.toml   # REMODEX_RELAY_BIND=0.0.0.0:8787
nsh check               # TypeScript 7 type check
nsh build               # compile to .nsh/out
nsh package             # bundle the app
```

Then open the Bridge tab, press **Copy pairing payload**, and paste it into the iPhone app. The
payload is a JSON document (`v: 2`) carrying the relay URL, session id, Mac device id, Mac identity
public key, display name and expiry — exactly what the phone's `CodexPairingQRPayload` parses.

## Interop harness

`tools/interop-harness.mjs` loads the **original** `phodex-bridge/src/secure-transport.js` from the
upstream checkout, together with the nsh modules (via `node --experimental-strip-types` and a
`.ts`-extension resolve hook), and runs two full sessions:

```sh
node --experimental-strip-types tools/interop-harness.mjs
# → [1] real Node bridge ⇄ nsh phone: pairing, serverHello verification, clientAuth,
#      both directions of encrypted traffic, counter-replay rejection, trusted reconnect,
#      epoch-mismatch reset, history replay with remodexReplayedEvent
# → [2] nsh bridge ⇄ nsh phone
# interop harness passed
```

Any drift in the transcript layout, nonce construction, HKDF info strings or frame envelope makes
this harness fail, which is why it is the gate for protocol work.

## Not in this build (and why)

| Original surface | Status here |
| --- | --- |
| Camera QR capture | Not possible: nsh exposes the photo library (`Picker.pickImages`), not a camera stream. Pairing is the payload as text (or a signed trusted resolve). |
| Home-screen widgets, StoreKit payments | nsh has no widget or payments API. |
| Animated pet atlases | `pet/list` and `pet/read` return manifests and sprite data URLs; the pet canvas (`src/ui/pet-atlas.ts`, `src/ui/pet-view.tsx`) crops the 1536×1872 sheet on a `<Canvas>` and plays the row that matches the open task. |
| APNs delivery | Implemented in `relay-server/src/push.rs`; delivery needs `REMODEX_APNS_KEY_ID`, `REMODEX_APNS_TEAM_ID`, `REMODEX_APNS_PRIVATE_KEY` (or `_PATH`) and `REMODEX_APNS_TOPIC`. |
| Codex desktop IPC | Replaced by the bridge's own rollout tail (`src/bridge/live-mirror.ts`) pushed as `remodex/history/appended`; `desktop/continueOnDesktop` hands a task back with `open -a Codex`. |

Everything else the shipping app calls is answered: pairing/E2EE, threads and turns, goals
(`thread/goal/get|set|clear` with `{objective, status, tokenBudget}`), attachments, approvals and
prompts, git (worktrees and PR drafts included), workspace reads and checkpoints, pets, voice, push
registration, `remodex/opencode/models`, `remodex/pi/models`, `desktop/preferences/update`, `desktop/wakeDisplay`,
`desktop/continueOnDesktop`, and the shell behind `terminal/*`.

### Capabilities

`nsh.json` grants what those paths need:

- `process.execute`: `codex`, `git`, `gh`, `zsh`, `sh`, `opencode`, `pi`, `caffeinate`, `open`, `launchctl`, `which`, `echo`
- `fs.read` and `fs.write`: `${homeDir}`, `${dataDir}` (the LaunchAgent plist and project edits both live under `$HOME`)
- `network.hosts`: `relay.remodex.dev`, `*.remodex.dev`, `chatgpt.com`, `localhost`, `127.0.0.1`; `network.sockets`: `127.0.0.1:9001`
- `picker`, `clipboard`, `openUrl`: enabled for attachment picking and link opening
- `notifications`: enabled so a finished turn can raise a system alert and set the app badge

The relay socket and HTTPS resolve use the Rust `Socket`/`Http` classes
(`src/relay/native-connector.ts`), so they also work on hosts whose `websocket`/`fetch` bindings are
missing — including the iOS simulator build verified below.

## Read next

- `ARCHITECTURE.md` — module map, end-to-end data flow, and the exact security protocol.
