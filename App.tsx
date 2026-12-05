import { Clipboard, Scroll, Text, View, effect, mount, signal } from "nsh";
import { Button, Editor } from "nsh/base";
import type { JSX } from "nsh/types";
import type { JsonValue } from "./src/core/json";

import { PREVIEW_NOTICE, previewController } from "./src/ui/controller";
import type { BridgeController, BridgeControllerSettings } from "./src/ui/controller";
import { createLiveController } from "./src/ui/live";
import {
  accountRows,
  bridgeDetailRows,
  recentLogLines,
  shortSessionId,
  stampLogLine,
  summarizeConnection,
  summarizePairingPayload,
  readTurnId,
  threadMessageLines,
} from "./src/ui/state";
import type {
  AccountRow,
  BridgeSnapshot,
  ConnectionTone,
  DetailRow,
  ThreadMessageLine,
  ThreadSummary,
} from "./src/ui/state";

type Screen = "bridge" | "chats" | "settings";

const SCREENS: { id: Screen; label: string }[] = [
  { id: "bridge", label: "Bridge" },
  { id: "chats", label: "Chats" },
  { id: "settings", label: "Settings" },
];

const TONE_CLASS: Record<ConnectionTone, string> = {
  live: "bg-emerald-500/15 text-emerald-600",
  handshake: "bg-amber-500/15 text-amber-600",
  reconnecting: "bg-amber-500/15 text-amber-600",
  offline: "bg-muted text-muted-foreground",
  blocked: "bg-rose-500/15 text-rose-600",
};

const ROW_TONE_CLASS: Record<DetailRow["tone"], string> = {
  neutral: "text-foreground",
  good: "text-emerald-600",
  warn: "text-amber-600",
};

function now(): number {
  return Date.now();
}

function card(title: string, subtitle: string | null, content: JSX.Element) {
  return (
    <View class="gap-3 rounded-(--radius) border border-border bg-card p-4">
      <View class="gap-0.5">
        <Text class="text-sm font-semibold text-card-foreground">{title}</Text>
        {subtitle ? <Text class="text-xs text-muted-foreground">{subtitle}</Text> : null}
      </View>
      {content}
    </View>
  );
}

function StatusPill(props: { label: string; tone: ConnectionTone }) {
  return (
    <View class={`rounded-full px-2.5 py-1 ${TONE_CLASS[props.tone]}`}>
      <Text class="text-xs font-medium">{props.label}</Text>
    </View>
  );
}

function DetailList(props: { rows: DetailRow[] }) {
  return (
    <View class="gap-2">
      {props.rows.map((row) => (
        <View class="flex-row items-center justify-between gap-3">
          <Text class="text-xs text-muted-foreground">{row.label}</Text>
          <Text class={`text-xs ${ROW_TONE_CLASS[row.tone]} ${row.mono ? "font-mono" : ""}`}>
            {row.value}
          </Text>
        </View>
      ))}
    </View>
  );
}

function NavButton(props: { label: string; active: boolean; onPress: () => void }) {
  return (
    <View
      role="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class={`rounded-(--radius) px-3 py-1.5 ${props.active ? "bg-primary" : "bg-muted"}`}
    >
      <Text class={`text-sm ${props.active ? "text-primary-foreground" : "text-muted-foreground"}`}>
        {props.label}
      </Text>
    </View>
  );
}

function ActionButton(props: { label: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Button
      disabled={props.disabled === true}
      onPress={props.onPress}
      class="rounded-(--radius) bg-primary px-3 py-1.5"
    >
      <Text class="text-sm text-primary-foreground">{props.label}</Text>
    </Button>
  );
}

function App() {
  const screen = signal<Screen>("bridge");
  const controller = signal<BridgeController | null>(null);
  const snapshot = signal<BridgeSnapshot>({ connectionStatus: "idle", encrypted: false });
  const pairingText = signal("");
  const log = signal<string[]>([]);
  const threads = signal<ThreadSummary[]>([]);
  const selectedThread = signal<{ id: string; title: string; lines: ThreadMessageLine[] } | null>(null);
  const promptDraft = signal("");
  const lastTurnId = signal<string | null>(null);
  const account = signal<AccountRow[]>([]);
  const notice = signal<string | null>(null);
  const busy = signal(false);
  const settingsDraft = signal<BridgeControllerSettings>({
    relayUrl: "",
    sessionId: "",
    displayName: "",
    workspaceDir: null,
  });
  const savedFlash = signal<string | null>(null);

  function refreshSnapshot(): void {
    const active = controller();
    if (!active) return;
    snapshot.set(active.snapshot());
    pairingText.set(active.pairingPayloadText());
    log.set(active.logLines());
    settingsDraft.set(active.settings());
  }

  async function refreshThreads(): Promise<void> {
    const active = controller();
    if (!active) return;
    busy.set(true);
    try {
      threads.set(await active.listThreads());
      notice.set(null);
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function refreshAccount(): Promise<void> {
    const active = controller();
    if (!active) {
      account.set(accountRows(null));
      return;
    }
    try {
      account.set(accountRows(await active.request("account/read", { refreshToken: false })));
    } catch {
      account.set(accountRows(null));
    }
  }

  async function openThread(thread: ThreadSummary): Promise<void> {
    const active = controller();
    if (!active || !active.live) {
      selectedThread.set({ id: thread.id, title: thread.title, lines: [] });
      return;
    }
    busy.set(true);
    try {
      const read = await active.request("thread/read", { threadId: thread.id });
      selectedThread.set({
        id: thread.id,
        title: thread.title,
        lines: threadMessageLines(read, 20),
      });
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function sendPrompt(): Promise<void> {
    const active = controller();
    const selected = selectedThread();
    const text = promptDraft().trim();
    if (!active || !selected) return;
    if (!text) {
      notice.set("Type what Codex should do first.");
      return;
    }
    if (!active.live) {
      notice.set("Sending needs the live bridge; this window is a preview.");
      return;
    }
    busy.set(true);
    try {
      const result = await active.request("turn/start", {
        threadId: selected.id,
        input: [{ type: "text", text }],
      } as unknown as JsonValue);
      lastTurnId.set(readTurnId(result));
      promptDraft.set("");
      notice.set(null);
      await openThread({ id: selected.id, title: selected.title } as ThreadSummary);
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function interruptTurn(): Promise<void> {
    const active = controller();
    const selected = selectedThread();
    if (!active || !selected || !active.live) {
      notice.set("Stopping a turn needs the live bridge.");
      return;
    }
    busy.set(true);
    try {
      const params: Record<string, unknown> = { threadId: selected.id };
      const turnId = lastTurnId();
      if (turnId) params.turnId = turnId;
      await active.request("turn/interrupt", params as unknown as JsonValue);
      notice.set("Interrupt requested.");
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function startTask(): Promise<void> {
    const active = controller();
    if (!active) return;
    if (!active.live) {
      notice.set("Starting a task needs the live bridge; this window is a preview.");
      return;
    }
    busy.set(true);
    try {
      const settings = active.settings();
      const params: Record<string, unknown> = {};
      if (settings.workspaceDir) params.cwd = settings.workspaceDir;
      await active.request("thread/start", params as unknown as JsonValue);
      await refreshThreads();
      notice.set("Started a fresh Codex task.");
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function copyPairing(): Promise<void> {
    try {
      await Clipboard.writeText(pairingText());
      notice.set("Pairing payload copied. Paste it into the iPhone app.");
    } catch {
      notice.set("Could not reach the clipboard; read the payload below.");
    }
  }

  async function saveSettings(): Promise<void> {
    const active = controller();
    if (!active) return;
    busy.set(true);
    try {
      await active.updateSettings(settingsDraft());
      refreshSnapshot();
      const flash = stampLogLine("settings applied", now());
      savedFlash.set(flash);
      notice.set(null);
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  async function restartBridge(): Promise<void> {
    const active = controller();
    if (!active) return;
    busy.set(true);
    try {
      await active.restart();
      refreshSnapshot();
      notice.set("The bridge restarted with a fresh five-minute pairing window.");
    } catch (error) {
      notice.set(error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  }

  effect(() => {
    let cancelled = false;
    void (async () => {
      const live = await createLiveController();
      if (cancelled) return;
      const active = live ?? previewController();
      controller.set(active);
      notice.set(live ? null : PREVIEW_NOTICE);
      refreshSnapshot();
      account.set(accountRows(null));
      await refreshThreads();
      await refreshAccount();
    })();
    return () => {
      cancelled = true;
    };
  });

  const summary = () => summarizeConnection(snapshot(), now());
  const pairing = () => summarizePairingPayload(pairingText(), now());
  const detailRows = () => {
    const active = controller();
    return bridgeDetailRows({
      snapshot: snapshot(),
      relayUrl: active?.settings().relayUrl ?? "",
      displayName: active?.settings().displayName ?? "",
      codexDescription: active?.codexDescription ?? "",
      now: now(),
    });
  };

  function renderBridge() {
    return (
      <View class="gap-4">
        <View class="flex-row items-center justify-between gap-3 rounded-(--radius) border border-border bg-card p-4">
          <View class="flex-1 gap-1">
            <Text class="text-base font-semibold text-card-foreground">{summary().label}</Text>
            <Text class="text-xs text-muted-foreground">{summary().hint}</Text>
          </View>
          <StatusPill label={snapshot().encrypted ? "Live" : "Waiting"} tone={summary().tone} />
        </View>

        {card("Pairing", "Scan this payload with Remodex on the iPhone.", (
          <View class="gap-2">
            <Text class="font-mono text-[11px] text-foreground">
              {pairing() ? pairing()!.expiresInLabel : "no payload"}
            </Text>
            <Scroll class="max-h-28 rounded-(--radius) border border-border bg-muted p-2">
              <Text class="font-mono text-[11px] text-muted-foreground">{pairingText()}</Text>
            </Scroll>
            <View class="flex-row gap-2">
              <ActionButton label="Copy pairing payload" onPress={() => void copyPairing()} />
              <ActionButton label="New pairing window" onPress={() => void restartBridge()} disabled={busy()} />
            </View>
          </View>
        ))}

        {card("This Mac", "What the phone sees once it connects.", (
          <DetailList rows={detailRows()} />
        ))}

        {card("Activity", "Local bridge log; nothing here is sent to the relay.", (
          <View class="gap-1">
            {recentLogLines(log(), 8).map((line) => (
              <Text class="font-mono text-[11px] text-muted-foreground">{line}</Text>
            ))}
            {log().length === 0 ? (
              <Text class="text-xs text-muted-foreground">No activity yet.</Text>
            ) : null}
          </View>
        ))}
      </View>
    );
  }

  function renderChats() {
    const selected = selectedThread();
    return (
      <View class="gap-4">
        <View class="flex-row items-center justify-between gap-3">
          <Text class="text-base font-semibold text-foreground">
            {threads().length} task{threads().length === 1 ? "" : "s"}
          </Text>
          <View class="flex-row gap-2">
            <ActionButton label="New task" onPress={() => void startTask()} disabled={busy()} />
            <ActionButton label="Refresh" onPress={() => void refreshThreads()} disabled={busy()} />
          </View>
        </View>
        <View class="gap-2">
          {threads().map((thread) => (
            <View
              role="button"
              accessibilityLabel={thread.title}
              onPress={() => void openThread(thread)}
              class="gap-1 rounded-(--radius) border border-border bg-card p-3"
            >
              <View class="flex-row items-center justify-between gap-2">
                <Text class="flex-1 text-sm font-medium text-card-foreground">{thread.title}</Text>
                <Text class="text-[11px] text-muted-foreground">{thread.updatedLabel}</Text>
              </View>
              {thread.preview ? (
                <Text class="text-xs text-muted-foreground">{thread.preview}</Text>
              ) : null}
              {thread.cwd ? (
                <Text class="font-mono text-[10px] text-muted-foreground">{thread.cwd}</Text>
              ) : null}
            </View>
          ))}
          {threads().length === 0 ? (
            <Text class="text-xs text-muted-foreground">
              {busy() ? "Loading tasks from Codex…" : "No tasks reported by Codex yet."}
            </Text>
          ) : null}
        </View>

        {selected ? (
          card(selected.title, `thread ${shortSessionId(selected.id)}`, (
            <View class="gap-1.5">
              {selected.lines.map((line) => (
                <View class="gap-0.5">
                  <Text class="text-[10px] uppercase tracking-wide text-muted-foreground">
                    {line.role}
                  </Text>
                  <Text class="text-xs text-foreground">{line.text}</Text>
                </View>
              ))}
              {selected.lines.length === 0 ? (
                <Text class="text-xs text-muted-foreground">This task has no readable turns yet.</Text>
              ) : null}
              <Editor
                value={promptDraft()}
                onChange={(event: { value: string }) => promptDraft.set(event.value)}
                language="plaintext"
                placeholder="Ask Codex to change something…"
                lineNumbers={false}
                softWrap
                class="mt-2 h-20 rounded-(--radius) border border-border bg-muted"
              />
              <View class="flex-row gap-2">
                <ActionButton label="Send to Codex" onPress={() => void sendPrompt()} disabled={busy()} />
                <ActionButton label="Stop turn" onPress={() => void interruptTurn()} disabled={busy()} />
              </View>
            </View>
          ))
        ) : null}
      </View>
    );
  }

  function renderSettings() {
    return (
      <View class="gap-4">
        {card("Relay", "The WebSocket relay the phone and this Mac meet at.", (
          <View class="gap-2">
            <Editor
              value={settingsDraft().relayUrl}
              onChange={(event: { value: string }) => settingsDraft.update((draft) => ({ ...draft, relayUrl: event.value }))}
              language="plaintext"
              lineNumbers={false}
              softWrap
              class="h-10 rounded-(--radius) border border-border bg-muted"
            />
            <Text class="text-[11px] text-muted-foreground">
              Session {shortSessionId(settingsDraft().sessionId)}
            </Text>
          </View>
        ))}

        {card("Identity", "How this Mac introduces itself to the phone.", (
          <View class="gap-2">
            <Editor
              value={settingsDraft().displayName}
              onChange={(event: { value: string }) => settingsDraft.update((draft) => ({ ...draft, displayName: event.value }))}
              language="plaintext"
              lineNumbers={false}
              softWrap
              class="h-10 rounded-(--radius) border border-border bg-muted"
            />
            <Text class="text-[11px] text-muted-foreground">
              Workspace: {settingsDraft().workspaceDir ?? "not set"}
            </Text>
          </View>
        ))}

        {card("ChatGPT", "Read from the Codex app-server, tokens never leave this Mac.", (
          <View class="gap-2">
            {account().map((row) => (
              <View class="flex-row items-center justify-between gap-3">
                <Text class="text-xs text-muted-foreground">{row.label}</Text>
                <Text class="text-xs text-foreground">{row.value}</Text>
              </View>
            ))}
          </View>
        ))}

        <View class="flex-row gap-2">
          <ActionButton label="Save settings" onPress={() => void saveSettings()} disabled={busy()} />
          <ActionButton label="Restart bridge" onPress={() => void restartBridge()} disabled={busy()} />
        </View>
        {savedFlash() ? (
          <Text class="font-mono text-[11px] text-muted-foreground">{savedFlash()}</Text>
        ) : null}
      </View>
    );
  }

  return (
    <View class="flex-1 gap-4 bg-background pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]">
      <View class="flex-row items-center justify-between gap-3 px-4 pt-4">
        <View class="gap-0.5">
          <Text class="text-lg font-semibold text-foreground">Remodex</Text>
          <Text class="text-[11px] text-muted-foreground">
            {controller() ? (controller()!.live ? "Bridge running on this Mac" : "Preview") : "Starting…"}
          </Text>
        </View>
        <StatusPill label={summary().label} tone={summary().tone} />
      </View>

      <View class="flex-row gap-2 px-4">
        {SCREENS.map((entry) => (
          <NavButton
            label={entry.label}
            active={screen() === entry.id}
            onPress={() => screen.set(entry.id)}
          />
        ))}
      </View>

      <Scroll class="flex-1 px-4 pb-4">
        <View class="gap-3">
          {notice() ? (
            <View class="rounded-(--radius) border border-border bg-muted p-3">
              <Text class="text-xs text-muted-foreground">{notice()}</Text>
            </View>
          ) : null}
          {screen() === "bridge" ? renderBridge() : null}
          {screen() === "chats" ? renderChats() : null}
          {screen() === "settings" ? renderSettings() : null}
        </View>
      </Scroll>
    </View>
  );
}

mount(App);
