# Architecture

## Shape of the system

```
                       ┌──────────────────────── iPhone ────────────────────────┐
                       │ phone role: same nsh app, iPhone screens (src/client)   │
                       │  pairing payload → E2EE client → JSON-RPC requests      │
                       └───────────────▲────────────────────────┬───────────────┘
                        encrypted      │                        │ encrypted
                        envelopes      │                        │ envelopes
                       ┌───────────────┴────────────────────────▼───────────────┐
                       │ relay (Rust: relay-server/, remodex-relay)              │
                       │  /relay/{sessionId}?role=mac|iphone|android            │
                       │  forwards opaque frames, keeps one Mac + one phone      │
                       │  /v1/trusted/session/resolve, /v1/pairing/code/resolve │
                       └───────────────▲────────────────────────┬───────────────┘
                                       │                        │
                              this rewrite (nsh)               │
   ┌───────────────────────────────────┴────────────────────────────────────────┐
   │ src/relay/client.ts      WebSocket pull loop, backoff, queue, close codes   │
   │ src/secure/mac.ts        clientHello → serverHello → clientAuth → envelopes │
   │ src/secure/replay.ts     outbound seq/epoch buffer, reset + gap frames      │
   │ src/bridge/session.ts    wiring: relay ⇄ secure ⇄ router ⇄ codex            │
   │ src/bridge/router.ts     initialize gate, account, runtime settings,        │
   │                          local handlers, then forward everything else       │
   │ src/bridge/git.ts        git/status,diff,commit,push,pull,branches,…        │
   │ src/bridge/workspace.ts  workspace/readFile, workspace/readImage            │
   │ src/codex/app-server.ts  JSON-RPC peer over the app-server stdio transport  │
   │ src/codex/transport.ts   launch plans, JSONL framing, spawn fallbacks       │
   │ src/ui/* + App.tsx       one window, two roles: Mac bridge and iPhone client│
   └─────────────────────────────────────────────────────────────────────────────┘
```

Both roles live in the same nsh app. `role = "mac"` runs the bridge (pairing payload,
relay, E2EE, Codex child process); `role = "phone"` runs the client against a Mac. The phone
role shares the exact protocol code, so a phone built from this repository can drive a bridge
built from this repository, or the original Node bridge, interchangeably.

## End-to-end flow

1. **Pairing.** `MacSecureTransport.createPairingPayload()` emits
   `{v:2, relay, sessionId, macDeviceId, macIdentityPublicKey, expiresAt, displayName}`. The payload
   is the QR code's contents; the phone role reads it with the camera or from a screenshot
   (`ext/remodex-scanner`), pastes it as text, or skips pairing entirely through a signed
   trusted-session resolve. The phone stores the Mac identity and opens the relay as `iphone`.
2. **Handshake.** The phone sends `clientHello` (identity + ephemeral X25519 key + nonce). The Mac
   builds the transcript, signs it with its Ed25519 identity, and answers `serverHello`
   (`keyEpoch`, `bridgeReplayEpoch`, `macSignature`, echoed `clientNonce`). The phone verifies,
   signs the same transcript plus the `client-auth` label, and sends `clientAuth`. Both sides derive
   `phoneToMac` / `macToPhone` AES-256-GCM keys from the X25519 shared secret with HKDF-SHA256 over
   `sha256(transcript)`; the Mac replies `secureReady`. Optionally the Mac also checks the phone
   against the relay's trusted-session resolve endpoint before trusting it.
3. **Traffic.** Every application message is a JSON-RPC envelope, wrapped as
   `{bridgeOutboundSeq?, payloadText}` inside `encryptedEnvelope` (`sender`, `counter`, `ciphertext`,
   `tag`). Nonces are `[1|2][counter as 11-byte BE]`, so directions never collide and replays are
   rejected by a strictly increasing counter.
4. **Reconnect.** The phone sends `resumeState{lastAppliedBridgeOutboundSeq, bridgeReplayEpoch}`.
   Matching epoch and a cursor inside the buffer → replay `seq > cursor` frames; a gap → emit
   `remodex/bufferedReplay/gap`; an epoch mismatch → `remodex/bufferedReplay/reset` plus
   `resetBridgeOutboundSeqTo`. Replayed notifications are tagged `params.remodexReplayedEvent`.
5. **Routing.** Each decrypted envelope reaches `createBridgeRouter.handle()`, which tries, in
   order: `initialize`/`initialized` compatibility gate → account surface
   (`account/status/read`, `getAuthStatus`, `account/login/openOnMac`, `voice/resolveAuth`) →
   thread runtime settings (`thread/settings/update`) → git (`GIT_LOCAL_METHODS`) → workspace
   (`WORKSPACE_READ_METHODS`) → **forward to Codex**. Unknown methods therefore keep working as long
   as `codex app-server` supports them.
6. **Outbound.** Codex responses/notifications go through `router.normalizeOutbound()` (marks the
   handshake warm, trims oversized `thread/read` payloads via `fitRelayPayload`) and are encrypted
   and queued. The Mac UI uses `session.codexRequest()` for its own reads (task list, account) so it
   never waits on the phone.

## Security protocol (exact)

Constants (`src/secure/protocol.ts`): `HANDSHAKE_TAG = "remodex-e2ee-v1"`,
`SECURE_PROTOCOL_VERSION = 2`, `CLIENT_AUTH_LABEL = "client-auth"`,
`MAX_PAIRING_AGE_MS = 300000`, `MAX_BRIDGE_OUTBOUND_MESSAGES = 500`,
`MAX_BRIDGE_OUTBOUND_BYTES = 10 MiB`.

Transcript — 14 length-prefixed fields (u32 BE length + bytes), in this order:

```
HANDSHAKE_TAG, sessionId, protocolVersion, handshakeMode, keyEpoch,
macDeviceId, phoneDeviceId, macIdentityPublicKey, phoneIdentityPublicKey,
macEphemeralPublicKey, phoneEphemeralPublicKey, clientNonce, serverNonce,
expiresAtForTranscript
```

Key schedule:

```
salt        = sha256(transcript)
infoPrefix  = HANDSHAKE_TAG|sessionId|macDeviceId|phoneDeviceId|keyEpoch
phoneToMac  = HKDF-SHA256(dh, salt, infoPrefix + "|phoneToMac", 32)
macToPhone  = HKDF-SHA256(dh, salt, infoPrefix + "|macToPhone", 32)
```

Signatures: `macSignature = Ed25519(macIdentity, transcript)`,
`phoneSignature = Ed25519(phoneIdentity, transcript ‖ lengthPrefixed("client-auth"))`.
Public keys travel as base64 of the raw 32-byte key; nonces as base64 of raw bytes.

Revoking a device (`MacSecureTransport.forgetTrustedPhone`) drops it from the trusted map, closes
the live channel when that phone is the one connected, and answers `secureError phone_not_trusted`
so the phone returns to "re-pair required" instead of retrying a dead channel. The bridge persists
the shortened map, so the revoke survives a restart; `tests/secure-revoke.test.ts` covers the
connected, unknown, reconnect-refused and re-pair paths.

Failure paths answer `secureError` with a stable code (`update_required`, `pairing_expired`,
`phone_not_trusted`, `phone_identity_changed`, `invalid_client_auth`, `invalid_envelope`,
`decrypt_failed`, …) — the same vocabulary the phone switches on.

## Bridge-owned methods

| Method                                                                                                      | Handled by                               | Notes                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `initialize` / `initialized`                                                                                | `bridge/router.ts` initialize controller | First call is forwarded so Codex sees it; the reply is normalized with `remodexRuntimeSettingsVersion: 2`. Later calls are answered locally. iPhone clients below 2.0 against a ≥ 2.0.0 bridge get `-32001 ios_app_update_required`. |
| `account/status/read`, `getAuthStatus`, `account/login/openOnMac`, `voice/resolveAuth`                      | `bridge/account.ts`                      | Merges `account/read` + `getAuthStatus` into a redacted snapshot; token material never crosses the relay.                                                                                                                            |
| `thread/settings/update`                                                                                    | `bridge/runtime-settings.ts`             | Forwards to Codex, then persists `{model, reasoningEffort, serviceTier}` per thread and pushes `remodex/runtimeSettings/updated`.                                                                                                    |
| `git/status`, `init`, `diff`, `commit`, `push`, `pull`, `branches`, `checkout`, `createBranch`, `remoteUrl` | `bridge/git.ts`                          | Runs the real `git` binary; failures map to `errorCode`s (`nothing_to_commit`, `pull_conflict`, `checkout_conflict_dirty_tree`, …) and JSON-RPC `-32000`.                                                                            |
| `workspace/readFile`, `workspace/readImage`                                                                 | `bridge/workspace.ts`                    | 2 MiB text / 8 MiB image caps, path containment, MIME sniffing, `notModified` support.                                                                                                                                               |
| context window (phone)                                                     | `thread/tokenUsage/updated` pushes it, `thread/contextWindow/read` fills it in | `src/ui/phone-context.ts` |
| fork destinations (phone) | `thread/fork` then `thread/settings/update` for a worktree | `src/ui/phone-fork.ts` |
| `review/start` (phone)                                                     | `src/ui/phone-review.ts` builds `{threadId, delivery:"inline", target}`; uncommitted changes or a base branch |
| everything else                                                                                             | Codex app-server                         | Forwarded verbatim with the original request id.                                                                                                                                                                                     |

## Relay client semantics

`createRelayClient()` connects, then pumps `connection.read()` forever. Drop handling classifies the
close code (`4001 mac_replaced`, `4002 session_unavailable`, `4003 phone_replaced`,
`4004 mac_absence_buffer_full`) and reconnects on the 1 s → 3 s ladder (max 10 attempts) unless the
code means "someone else owns this session". Send calls made while offline queue and flush on open.

## Phone role (`src/client`)

The composer's pickers mirror the original app: model and effort come from
`model/list`, Fast rides on `serviceTier`, plan mode rides on `collaborationMode`,
and the access picker walks both the modern sandbox object and the legacy
`workspace-write` / `danger-full-access` spellings until the Mac accepts one.

- `phone-session.ts` — resolves the Mac (pasted payload, or `POST /v1/trusted/session/resolve`
  with a signed transcript), connects to the relay as `iphone`, runs `clientHello` →
  `serverHello` (signature verified against the Mac identity key) → `clientAuth` →
  `secureReady`, then sends `resumeState` and pumps decrypted envelopes into a JSON-RPC peer.
  It exposes `initialize`, `listThreads`, `readThread`, `startTurn`, `interruptTurn` and
  `accountStatus`, plus state/notification subscriptions and the same relay close-code
  semantics as the Mac role (1 s → 3 s backoff, 10 attempts).
- `profile.ts` — the persisted phone identity (`dev_…` + Ed25519 key pair) and the trusted Mac
  record; a JSON file in `${dataDir}/phone-profile.json` on the desktop.
- `memory-relay.ts` — an in-process relay used by tests and previews. It reproduces the
  production rules that matter: a phone connecting with no Mac gets `4002`, a second Mac
  replaces the first (`4001`), a second phone replaces the first (`4003`).
- `src/ui/phone-controller.ts` — the UI surface (connect, tasks, prompts, account, plus a generic
  `request(method, params)` used by the phone Tools tab for git, shell, voice, pets, OpenCode and
  APNs registration). It also owns the composer's runtime choices the iPhone app exposes:
  `turnOptions` / `setTurnOptions` keep Fast mode (`serviceTier: "priority"`) and plan mode
  (`collaborationMode: { mode: "plan", settings: { model, reasoning_effort } }`) per task, and
  `turnStartExtra` folds them into `turn/start` next to the legacy top-level `model` / `effort`
  only when they are on. Plan mode without a known model is refused with the app's wording
  ("Plan mode needs a model") instead of sending a turn Codex would reject.
  `src/ui/live-phone.ts` is the desktop wiring; App.tsx renders it behind the
  "This iPhone" switch. `createLivePhoneController()` returns `{controller, problem}`: when host
  capabilities or the Rust socket fail, the UI shows the reason and marks the panels as a preview
  instead of silently pretending to be live.

## Testing strategy (722 nsh tests across 84 files, 43 Rust tests, 2 node harnesses + e2e)

- **Pure core** (encoding, protocol, replay, budgets, git/workspace, router, UI state) is
  dependency-free and table-tested.
- **Host boundaries** are injected interfaces, so `tests/bridge-session.test.ts` runs a whole
  handshake + routing session with fake relay socket, fake clock and fake git.
- **Protocol truth** comes from `tools/interop-harness.mjs`, which drives the original Node bridge
  and the nsh implementation against each other in one process.
- **Both roles end to end**: `tests/phone-session.test.ts` and `tests/phone-controller.test.ts`
  pair a real `PhoneSession` against a real `BridgeSession` over the in-process relay, with a
  fake Codex app-server, and assert the handshake, `initialize` gating, task reads, prompts and
  notifications.
- **UI** is exercised through `nsh/test`'s accessibility tree (`open`, `press`, `waitUntil`),
  including switching into the phone role.

## Bridge-owned methods (executed on the Mac, never forwarded to Codex),

| Group               | Methods                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| initialize gate     | `initialize`, `initialized` (compatibility gate for iOS < 2.0, `remodexRuntimeSettingsVersion: 2`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| account             | `account/status/read`, `getAuthStatus`, `account/login/openOnMac`, `voice/resolveAuth`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| command line | `ext/remodex-cli` (Rust) is the `remodex` binary: launchd start/stop/status, pairing payload from `~/.remodex/pairing-state.json`, trust reset, `codex://threads/<id>` resume from `last-thread.json`, rollout tail. The app writes those files; the CLI never mints keys |
| collaboration modes | `collaborationMode/list` is probed once per connection (forceable) and cached; plan mode stays available when the runtime omits the endpoint but the Mac already stored a plan, so a stored plan is never silently dropped                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| file preview        | tapping a path in the timeline opens it (`workspace/readFile`); the second open sends `ifByteLength`/`ifMtimeMs`, so an unchanged file comes back as `notModified` instead of its body                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| git toolbar         | `src/ui/phone-git.ts` ports the turn's Git actions: `disabledGitActions` decides what a repo state allows (nothing but Initialize outside a repo, no commit on a clean tree, no push without an upstream or something to send, no PR on a detached HEAD), a stacked action subscribes to `git/stackedAction/progress` under its own `progressId` and folds `started`/`completed`/`skipped` into the phase list, and `gitErrorMessage` words the bridge's error codes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| image preview       | `workspace/readImage` with `maxPixelDimension: 1600`; the answer becomes a `data:` URL for the card, and the memo (`ifByteLength` / `ifMtimeMs` / `ifPreviewMaxPixelDimension`) turns the next open of the same image into `notModified`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `src/ui/phone-images.ts`                                                                                      |
| undo                | `src/ui/phone-revert.ts` reads `workspace/revertPatchPreview` / `Apply` answers (blocked by staged files first, then unsupported changes, then conflicts), picks the newest captured diff for the turn out of `turn/diff/updated`, and refuses to offer the button when a task has no diff                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| mentions            | `src/ui/phone-mentions.ts` decodes `skills/list` (bucketed per cwd, flat `data[]`, or top-level `skills`, merged with the global list so an enabled duplicate wins) and `plugin/list` marketplaces, keeps only `installed` / `enabled` / `INSTALLED_BY_DEFAULT` plugins, resolves `@skill` / `@plugin` tokens against the task's cwd, and sends them as `{type:"skill"}` / `{type:"mention"}` turn input items                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |                                                                                                               | mentions    | `src/ui/phone-mentions.ts` decodes `skills/list` (bucketed per cwd, flat `data[]`, or top-level `skills`, merged with the global list so an enabled duplicate wins) and `plugin/list` marketplaces, keeps only `installed` / `enabled` / `INSTALLED_BY_DEFAULT` plugins, resolves `@skill` / `@plugin` tokens against the task's cwd, and sends them as `{type:"skill"}` / `{type:"mention"}` turn input items |
| file completion     | `src/ui/phone-files.ts` decodes `fuzzyFileSearch` replies (`result.files`, else `matches`/`items`), keeps the runtime's score and `indices`, trims a path to its root, and ranks by score, then shortest path, then name; `fileQueryFor`/`insertFileMention` own the trailing `@token` so the composer never rewrites the rest of the prompt                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| goals               | `src/ui/phone-goal.ts` mirrors the persisted `thread/goal/*` goal: the tri-state budget (`keep` omits the field, `null` removes it, a number sets it) matches the wire, an empty objective or unknown status is not a goal, and a runtime that answers `-32601` or "goals feature is disabled" is reported as unsupported instead of as a failure. `thread/goal/updated` and `thread/goal/cleared` keep the chip live.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| approvals           | `item/autoApprovalReview` becomes its own row (`auto-approval-review:<id>`, action summary + rationale) and a terminal review is never reopened by a late non-terminal replay; a live denial earns a one-shot `thread/approveGuardianDeniedAction` token (15 min, 10 tokens, never persisted), the canonical event is rebuilt in the runtime's spelling (`turn_id`, `apply_patch`, `tool_name`, `decision_source`), a replayed or unpromptable review offers no button, and a transport failure fails closed because the server does not dedupe approvals                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| models              | `model/list` is fetched once per connection (forced on demand) and parsed from every field spelling the bridge has shipped; the composer offers only models this Mac lists, hides Fast for a model without the priority tier, and falls back to a model's own default when a stored effort is not supported                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| access modes        | `src/ui/phone-access.ts` maps the iPhone picker's three modes onto the two parameter generations (`approvalPolicy` + `approvalsReviewer`, `sandbox` + `sandboxPolicy`), and `setAccessMode` walks that ladder like `sendRequestWithSandboxFallback`: a Mac that rejects one field gets the next spelling, while `thread not found` or a transport failure stops the retries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| desktop handoff     | `workspace/continueOnDesktop` releases the thread first — `thread/loaded/list`, `thread/read` (refuses an active run with `handoff_thread_busy`), `thread/unsubscribe`, then polls until Codex drops it (`handoff_writer_release_unsupported` / `handoff_writer_release_failed` otherwise) — before `open -a Codex`; while a handoff runs the router refuses that thread's `turn/*`, `review/start` and mutating `thread/*` requests with `handoff_in_progress`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| usage limits        | `account/rateLimits/read` (retried with `{}` when the runtime rejects `null`), merged with realtime `account/rateLimits/updated` into keyed buckets; `src/ui/phone-usage.ts` decodes keyed, nested, enveloped and flattened payloads and labels each window by duration (`5h`, `Weekly`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| activity            | `src/bridge/activity.ts` projects app-server notifications per thread (`thread/started`, `thread/name/updated`, `thread/status/changed`, `thread/closed`, `turn/started`, `turn/completed`, `item/started`/`item/completed`, approval and user-input requests, archive/delete) into a bounded entry — runtime, active turns, attention flags, last outcome, latest item — where a replayed `active` after terminal work is refused and a single request id can only hold one attention flag; `createActivityDelivery` coalesces at 225 ms but flushes runtime/attention changes at once, drops a batch when nothing followed changed, and stamps `baseRevision`/`revision` so the phone can detect a lost frame. The phone opts in per task with `remodex/activity/subscribe`, the answer is a snapshot, `src/ui/phone-activity.ts` mirrors it (resetting on a new epoch, resubscribing on a revision gap) and `activityBadge` gives the task row its "Running" / "Needs approval" / "Failed" word |
| runtime settings    | `thread/settings/update` (forwarded, then committed to the store and mirrored as `remodex/runtimeSettings/updated`); every `thread/list` / `thread/read` / `thread/resume` response is walked once so each row carries `runtimeSettings` plus the legacy flat `model` / `reasoningEffort` / `serviceTier` (`priority` reported back as `fast`), exactly as the original bridge attaches it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| git                 | `status`, `init`, `diff`, `commit`, `push`, `pull`, `branches`, `branchesWithStatus`, `checkout`, `createBranch`, `remoteUrl`, `log`, `stash`, `stashPop`, `resetToRemote`, `generateCommitMessage`, `generatePullRequestDraft`, `createPullRequest`, `runStackedAction` (+ `git/stackedAction/progress` notifications)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| worktrees           | `createWorktree`, `createManagedWorktree`, `listManagedWorktrees`, `removeWorktree`, `removeWorktreeSafely` (managed root `${homeDir}/.remodex/worktrees`, branch deletion never drops unmerged commits)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| workspace           | `workspace/readFile`, `workspace/readImage`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| checkpoints         | `workspace/checkpointCapture`, `checkpointCopy`, `checkpointDiff`, `checkpointRestorePreview`, `checkpointRestoreApply` (hidden `refs/remodex/checkpoints/**` commits; capture uses `git stash create` so the index and worktree are untouched, untracked files are snapshotted under `${dataDir}/checkpoints`, restore takes a `restore-backup` checkpoint first)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| revert              | `workspace/revertPatchPreview`, `revertPatchApply`, `revertPatchBatchPreview`, `revertPatchBatchApply` (refuses binary/rename/mode-only patches and staged targets; reverse `git apply --3way` with a plain fallback; batch previews run in a sandbox repo and apply restores a file backup if a step fails)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| project             | `project/quickLocations`, `projectlessRoots`, `listDirectory`, `searchDirectories`, `validatePath`, `createDirectory`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| context             | `thread/contextWindow/read` (token usage from `~/.codex/sessions/**/*.jsonl`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| thread rows         | every `thread/list` / `thread/read` / `thread/resume` reply is annotated with `forkedFromId` / `threadSource` read from the rollout's first `session_meta` line (bounded 256 KiB head, LRU-cached; only blanks are filled) and, for rows under `~/.codex/worktrees/<token>/<repo>`, `worktreeOriginPath` derived from that worktree's `.git` file, so the phone groups worktree chats under their source checkout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ChatGPT sign-in     | `src/bridge/pending-login.ts` watches the forwarded `account/login/start` reply (Codex answers it, because the phone opens that URL itself) and remembers the login for two minutes, which is what makes `account/status/read` answer `pending_login`, what `account/login/openOnMac` opens with `open`, and what a rejected start, `account/login/cancel`, `account/logout`, `account/login/completed` or `account/updated` clears; `account/login/complete` forwards `{loginId, callbackUrl}` and drops the record. `src/ui/phone-login.ts` mirrors the Swift state (login reused until `expiresAt`, call-back valid for ten minutes, only `phodex://auth/gpt/callback` accepted), persists it per Mac in the profile, and `src/ui/phone-links.ts` keeps `phodex://thread/<id>` links routing to tasks instead of to a sign-in                                                                                                                                                                   | `src/bridge/pending-login.ts`, `src/ui/phone-login.ts`, `src/ui/phone-links.ts`, `src/ui/phone-controller.ts` | ✅ 16 tests |
| turn history paging | `src/ui/thread-paging.ts` asks `thread/turns/list` for five turns newest-first (`sortDirection: "desc"`, `itemsView: "full"`), decodes `data`/`items`/`turns` plus a cursor, and reverses the page for the timeline. `src/ui/phone-controller.ts` opens a task through that endpoint and falls back to a single `thread/read` when the runtime refuses it (`-32601`, unknown method, `excludeturns`); the refusal is remembered for the connection. `ThreadModel.prependHistoryTurns` gives older rows orders below the earliest known one, so "Load earlier turns" never reorders the live timeline. |
| live session events | `src/client/thread-model.ts` applies the original event vocabulary: streamed item deltas grow one row per item (command, tool and file-change output buffered on the row detail and shown as its last lines), `thread/status/changed` puts the running indicator up for a run this phone never saw start (a replayed status is ignored), and `thread/replaced` asks the screen to re-read a thread the runtime re-keyed. `src/ui/phone-controller.ts` surfaces `account/login/completed` / `account/updated`: a failed sign-in becomes a visible alert, and both bump a revision the account card watches.                                                                                                                                                                                                                                                                                                                                                                                         |

| diagnostics | `src/ui/phone-diagnostics.ts` renders the About card's pasteable report: versions, connection state, shortened device ids, the relay *host* only (never the session id), and the last error; `HOW_IT_WORKS` carries the three-line explanation the original's About card linked out to. |
Everything else (`thread/*`, `turn/*`, `item/*`, `review/*`, `account/read`, `getAuthStatus` fall-through) is forwarded to `codex app-server` with the phone's request id preserved. `git/transferManagedHandoff` is handled locally by `src/bridge/handoff.ts`, which transfers the managed worktree as a patch plus untracked files instead of relying on the private desktop IPC. Server-initiated requests (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval`, `item/tool/requestUserInput`) are forwarded to the phone untouched, and the phone answers them with a JSON-RPC _result_ carrying the same id (`src/client/phone-session.ts` → `respondToRequest`).

## Codex draft helper

`git/generateCommitMessage` and `git/generatePullRequestDraft` run
`codex exec --ephemeral -C <cwd> -m gpt-5.4-mini --output-schema <schema.json> -o <out.json> -`
with the prompt on stdin (`src/bridge/codex-exec.ts`, 120 s timeout, patch clipped to 80 KiB,
fallback to the Codex.app bundle when the `codex` binary is missing). `git/createPullRequest`
shells out to `gh` (120 s timeout, `pr list` then `pr create`).

## Rust relay server (`relay-server/`)

`remodex-relay` is the deployment half of the relay contract, written in Rust because nsh modules
cannot listen on a socket:

| Concern         | Implementation                                                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Transport       | Axum 0.7, `GET /relay/:sessionId` upgraded to WebSocket, one writer task per socket                                                       |
| Roles           | `x-role` header or `?role=`; mac, iphone, android; 4000 when missing/invalid                                                              |
| Replacement     | new Mac closes the previous one with 4001, a newer phone closes the previous one with 4003                                                |
| Mac absence     | mobile frames are rejected with 4004 while the Mac is away; after `grace` the route is dropped and clients get 4002                       |
| Liveness        | `heartbeat` ping per socket; a silent socket is closed with 4002 `Relay heartbeat stalled`                                                |
| Registration    | `x-mac-*` headers or a `relayMacRegistration` control message, which is swallowed and merged                                              |
| Trusted resolve | `POST /v1/trusted/session/resolve`, 90 s skew, nonce replay cache, Ed25519 verification                                                   |
| Pairing code    | `POST /v1/pairing/code/resolve`, 8–12 character codes                                                                                     |
| Push            | `POST /v1/push/session/register-device`, `POST /v1/push/session/notify-completion`                                                        |
| Health          | `GET /health` with session and push counters                                                                                              |
| Resolve order   | a phone resolves to the newest live Mac session advertising its device id, so a bridge restart never strands the phone on the old session |

`tests/relay_wire.rs` drives it with real WebSocket and HTTP clients: routing, replacement codes,
grace expiry, resolve outcomes (200/400/401/403/404/409), pairing codes and push endpoints.

## Phone client (`src/client`, `src/ui/phone-*`)

- `thread-model.ts` folds `thread/read` snapshots and live notifications into an ordered message
  list keyed by item id, so streaming updates never reshuffle and replayed frames never duplicate.
  Kinds map to the client vocabulary (`chat`, `thinking`, `toolActivity`, `fileChange`,
  `commandExecution`, `plan`, `userInputPrompt`, `autoApprovalReview`, `subagentAction`).
- `phone-controller.ts` owns pairing, reconnect, thread list/search, per-thread models, steering,
  interrupt, settings updates (`thread/settings/update`) and a bounded notification feed.
- `phone-sidebar.ts` carries the iPhone sidebar's grouping rules verbatim: a pinned task pulls its
  forks along, a managed worktree groups under the checkout it was cut from, projectless chats
  (a missing `cwd`, a generated `~/Documents/Codex/<date>/<slug>`, or `<CODEX_HOME>/threads/<id>`)
  leave the project sections, and running or waiting work sorts above newer idle work.
- `phone-views.ts` is the pure presentation layer (rows, plan steps, status line, settings rows) so
  the screens can be asserted without a host.

## Mac-side subsystems

| Module                          | Behaviour                                                                                                                                                                                                                                             |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/bridge/pet.ts`             | pets/avatars manifests, PNG/WebP dimension parsing, 1536×1872 validation                                                                                                                                                                              |
| `src/bridge/voice.ts`           | 24 kHz mono WAV / M4A checks, size and duration limits, ChatGPT multipart upload                                                                                                                                                                      |
| `src/bridge/push.ts`            | device registration, completion dedupe, preview clamping, tracker over outbound frames                                                                                                                                                                |
| `src/bridge/opencode.ts`        | `opencode serve` lifecycle, `opencode:` thread ids, model catalogue                                                                                                                                                                                   |
| `src/bridge/handoff.ts`         | file-transported handoff descriptor instead of private desktop IPC                                                                                                                                                                                    |
| `src/bridge/live-mirror.ts`     | follows the desktop rollout tail for a thread and pushes only unseen messages to the phone (`remodex/history/appended`) — the shared-history behaviour the desktop IPC used to provide                                                                |
| `src/bridge/history.ts`         | rollout JSONL → ordered messages (chat / thinking / tool call), used by the mirror and by tests                                                                                                                                                       |
| `src/bridge/launch-agent.ts`    | LaunchAgent plist + `install`/`uninstall`/`status` (the `remodex up` equivalent, `launchctl bootstrap gui/<uid>`)                                                                                                                                     |
| `src/relay/native-connector.ts` | relay socket and HTTPS resolve through the Rust core (`Socket`/`Http`), so the phone role also runs where `websocket`/`fetch` bindings are missing; `Socket::poll(0)` makes each idle read a bounded syscall instead of a blocking wait               |
| `src/bridge/terminal.ts`        | shell (`/bin/zsh -i`) behind `terminal/start                                                                                                                                                                                                          | write | stop | status`; output is streamed to the phone as `remodex/terminal/output` |
| `src/ui/phone-scan.ts`          | what a scanned code is: the payload itself, an `RMX1:` token, the eight-character code beside the QR, a bridge that needs updating, or a refusal with the sentence to show                                                                            |
| `src/ui/phone-scanner.ts`       | the camera behind the `PairingScanner` interface (`remodex-scanner`), replaceable so tests pair without one                                                                                                                                           |
| `src/bridge/threads.ts`         | bridge-owned thread/account/desktop actions: archive, unarchive, fork, generateTitle, rename (name/set), turns list, local search, goals, account login/cancel/logout (auth URL never leaves the Mac), activity, desktop preferences and display wake |

## Rust core (`ext/remodex-native`)

The nsh package is a mixed app: TSX for the UI and the protocol state machines, a Rust nshm
crate for everything that touches bytes on the wire.

| Rust item                                                              | Kind      | Used by                                    |
| ---------------------------------------------------------------------- | --------- | ------------------------------------------ |
| `Codec.base64Encode/Decode`, `hexEncode/Decode`, `utf8/text`           | module fn | `src/secure/rust-backend.ts`               |
| `Codec.lengthPrefixed`, `transcript`, `sha256`, `aesNonce`, `hkdfInfo` | module fn | transcript framing, nonce, salts           |
| `Gateway.x25519Generate/Secret`, `ed25519Sign/Verify`, `hkdfHex`       | module fn | session-key derivation                     |
| `AeadKey.seal/open`                                                    | class     | AES-256-GCM for every envelope             |
| `SecureSession`                                                        | class     | both direction keys from one X25519 secret |

`src/secure/backend.ts` defines `SecureBackend`; `webCryptoBackend` is the reference and
`rustBackend` the shipped provider. `src/bridge/desktop.ts` calls `setSecureBackend(rustBackend)`
before the relay client starts, so production traffic is Rust-sealed. Parity is enforced by
`tests/secure-backend.test.ts` (identical SHA-256, nonce bytes, transcript bytes, HKDF keys,
ciphertext and tag; cross-decryption in both directions) and by `cargo test` in the crate.

`Socket` (tungstenite) opens `ws://` and `wss://` alike, arms a 1 ms TCP read timeout **after** the
TLS handshake (a duplicated fd shares the socket option, so writes stay blocking), and `poll` maps a
timeout to `null` rather than an error. `tls_tests::wss_poll_returns_while_the_relay_is_idle` runs a
real rustls server that sends one frame and then sleeps, and fails if the timeout is removed.

`desktop.ts` uses `createPreferredRelayConnector()`: the Rust socket first, an `nsh` WebSocket
connector as fallback, so a host without either reports why instead of hanging the render loop.

Ed25519 identity keys and the X25519 agreement stay on WebCrypto because nsh hands keys out
through that API; the Rust crate re-implements those primitives too and the parity tests cover
them, so moving them over does not change the wire format.

## QR scanner (`ext/remodex-scanner`)

A second nshm, shaped after Tauri's barcode-scanner plugin, so a phone can pair by looking at the
Mac's code. The platform half and the decoding half are separate on purpose:

| Piece                        | Where                                               | What it does                                                                                                                                                                                                        |
| ---------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Scanner.scan({timeoutMs?})` | `src/ios.rs` on iOS, `src/unsupported.rs` elsewhere | presents the system camera (`AVCaptureSession` + `AVCaptureMetadataOutput` limited to QR + an `AVCaptureVideoPreviewLayer` over the hosting view controller) and resolves with the first code the system recognises |
| `Scanner.available()`        | same                                                | whether the Info.plist usage string and a camera both exist — the simulator answers `false`                                                                                                                         |
| `Scanner.decode(bytes)`      | `src/lib.rs`                                        | reads a code out of picture bytes with `rqrr`, so a screenshot pairs when the camera is refused; also what the tests exercise                                                                                       |
| `tests`                      | `src/tests.rs`                                      | `qrcodegen` draws codes that `rqrr` reads back, at four rotations, plus PNG bytes and a frame with no code                                                                                                          |

The camera session is started on its own queue (`startRunning` blocks, so it cannot run on the main
thread), the preview layer is resized in `layoutSubviews`, and dismissal stops the session on a
background thread before the controller goes away. Scanning is a latch: one code, one answer, and a
second `scan` while one runs reports `ECANCELED` instead of fighting for the camera.

What a code means is decided in TypeScript, not in the plugin: `readPairingCode` accepts the payload
JSON, the paste-friendly `RMX1:` base64 token and the short code printed beside the QR, and answers
`updateRequired` for a bridge of another version instead of a generic "invalid code". A scan never
pairs on its own — it fills the field, and the user presses Pair — so a mis-scan cannot replace a
Mac the phone already trusts.
