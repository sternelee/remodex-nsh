# Remodex (nsh rewrite)

A rewrite of [Remodex](../remodex-main) — the tool that lets an iPhone drive Codex running on a
Mac — on top of the **nsh** framework (a Rust runtime that runs TypeScript/TSX natively and
compiles to a QuickJS bytecode bundle).

The rewrite keeps the wire format **byte-for-byte compatible** with the shipping iPhone app and
relay, so the original phone app pairs with this bridge without changes.

```
iPhone (original SwiftUI app)  ──WSS──▶  relay  ──WSS──▶  this bridge (nsh)  ──stdio JSONL──▶  codex app-server
        end-to-end encrypted, relay only forwards opaque frames
```

## What is implemented

| Area | Files | Status |
| --- | --- | --- |
| **Rust core**: base64/hex, length-prefixed transcript, GCM nonce, SHA-256, HKDF-SHA256, AES-256-GCM, X25519, Ed25519 | `ext/remodex-native/src/lib.rs` | ✅ 8 `cargo test` + 7 parity tests |
| Binary framing (utf8/base64/hex, u32/u64 BE, length-prefixed) | `src/core/encoding.ts` | ✅ 5 tests |
| Timestamps, clock formatting, JSON helpers, path helpers | `src/core/time.ts`, `src/core/json.ts`, `src/core/paths.ts` | ✅ 15 tests |
| E2EE handshake (X25519 + HKDF-SHA256 + Ed25519 + AES-256-GCM) | `src/secure/protocol.ts`, `keys.ts`, `phone.ts`, `mac.ts` | ✅ 11 tests, verified against the real Node transport |
| Outbound replay buffer (seq, epoch, reset/gap frames) | `src/secure/replay.ts` | ✅ |
| Relay client (roles, close codes, backoff, queueing) | `src/relay/url.ts`, `client.ts`, `registration.ts`, `trusted-session.ts` | ✅ 11 tests |
| Codex app-server transport (launch plans, JSONL framing, fallbacks) | `src/codex/transport.ts` | ✅ 10 tests |
| JSON-RPC peer (ids, timeouts, pending map, server requests) | `src/codex/rpc.ts`, `app-server.ts` | ✅ |
| Phone routing: initialize compatibility gate, account status, runtime settings, forward everything else | `src/bridge/router.ts`, `account.ts`, `compat.ts`, `runtime-settings.ts` | ✅ 21 tests |
| Local git surface: status/diff/commit/push/pull/branches/log/stash/reset, managed worktrees, drafts via `codex exec`, PRs via `gh`, stacked actions | `src/bridge/git.ts`, `codex-exec.ts`, `local-handlers.ts` | ✅ 33 tests |
| Workspace reads (`workspace/readFile`, `readImage`) | `src/bridge/workspace.ts` | ✅ 6 tests |
| Project folder picker (`project/*`) and context-window usage from rollout JSONL | `src/bridge/project.ts`, `rollout.ts` | ✅ 14 tests |
| Bridge session (relay ⇄ E2EE ⇄ Codex, status heartbeat, payload budgeting) | `src/bridge/session.ts`, `status.ts`, `relay-budget.ts`, `desktop.ts` | ✅ 3 end-to-end tests |
| Desktop window (pairing, tasks, composer, settings, activity log) | `App.tsx`, `src/ui/*` | ✅ 14 UI tests |
| **iPhone role**: phone handshake, `initialize`, task list/read, prompts, interrupt, account | `src/client/phone-session.ts`, `src/ui/phone-controller.ts` | ✅ 5 session + 4 controller tests |
| In-process relay for tests and previews (4001/4002/4003 semantics) | `src/client/memory-relay.ts` | ✅ covered by the client tests |
| Phone role in the same window (Pair / Tasks / Account screens) | `App.tsx`, `src/ui/live-phone.ts`, `src/client/profile.ts` | ✅ 3 UI tests |
| Real host adapters (process/fs/websocket/fetch) with capability detection | `src/bridge/desktop.ts` | built + type-checked |

`nsh check` is clean, `nsh test` is **122 passed / 0 failed**, `nsh build` emits a 394 KB bytecode
bundle, and `tools/interop-harness.mjs` proves the handshake against the original implementation.

## What is deliberately not ported

These either need a capability nsh does not expose, or belong to the phone app that keeps running
the original binary:

1. **Relay server** (`relay/relay.js`, `server.js`). nsh has no listener API — `websocket` is
   client-only and there is no `net`/`http` server. This rewrite implements the relay *client* and
   the trusted-session resolve protocol; deploy the original Node relay unchanged.
2. **iPhone app UI** (`CodexMobile/`, ~710 files). The phone keeps its SwiftUI app; this bridge is
   what it talks to. The nsh UI in this repo is the Mac-side window and also builds for iOS/web via
   `nsh run --target ios|web`.
3. **Desktop IPC handoff, pet, voice, APNs push, OpenCode runtime** (`desktop-ipc-*.js`,
   `pet-handler.js`, `voice-handler.js`, `push-notification-tracker.js`, `opencode-runtime.js`).
   These depend on private macOS IPC ports, the Anthropic/OpenAI voice endpoints, APNs keys, and a
   second agent runtime. Requests for them are still forwarded to Codex, so the phone degrades to
   "method unsupported" instead of breaking the session. The exception is `git/transferManagedHandoff`,
   which is forwarded only because it needs the desktop IPC handoff.

## Capabilities (why the window may show a preview)

`nsh.json` declares what the bridge may touch:

```json
{
  "capabilities": {
    "fs": { "read": ["${homeDir}", "${dataDir}"], "write": ["${dataDir}"] },
    "process": { "execute": ["codex", "git", "gh", "echo"], "env": ["HOME", "PATH", "USERPROFILE", "SystemRoot"] },
    "network": { "hosts": ["relay.remodex.dev", "*.remodex.dev", "localhost"], "sockets": ["127.0.0.1:9001"] }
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

`process`, `websocket` and `fetch` are **desktop-only** capabilities. Under `nsh test` (headless)
they are unavailable, so every host-dependent piece is injected (`RelayConnector`, `CodexSpawn`,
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
nsh run --target ios    # same UI for the phone canvas
nsh run --target web

nsh test                # 192 tests, headless, no capabilities needed
(cd ext/remodex-native && cargo test)   # 8 Rust tests for the wire core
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

## Read next

- `ARCHITECTURE.md` — module map, end-to-end data flow, and the exact security protocol.
