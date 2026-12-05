// Relay socket client.
//
// The host WebSocket API is pull-based (`read()` returns the next message), so
// this client owns a read loop, drains a write queue, and reconnects with the
// same 1s/3s backoff ladder the iPhone app uses.

import { fromUtf8 } from "../core/encoding";
import {
  buildRelaySocketUrl,
  classifyRelayClose,
  shouldReconnectAfterClose,
  type RelayCloseReason,
  type RelayRole,
} from "./url";
import { buildMacRelayHeaders, type MacRelayRegistration } from "./registration";

/** The subset of a WebSocket connection this client depends on. */
export interface RelaySocketLike {
  write(data: string): Promise<void>;
  read(): Promise<string | Uint8Array | null>;
  close(code?: number, reason?: string): Promise<void>;
  readonly closeCode: number | null;
  readonly closeReason: string | null;
}

export type RelayConnector = (url: string, headers: Record<string, string>) => Promise<RelaySocketLike>;

export type RelayStatus = "idle" | "connecting" | "open" | "reconnecting" | "closed";

export interface RelayClientOptions {
  relayUrl: string;
  sessionId: string;
  role?: RelayRole;
  registration?: MacRelayRegistration;
  connector: RelayConnector;
  onMessage: (text: string) => void;
  onOpen?: () => void;
  onClose?: (reason: RelayCloseReason, closeCode: number | null) => void;
  onError?: (error: Error) => void;
  /** Backoff ladder in milliseconds; the last entry repeats. */
  backoffMs?: number[];
  maxReconnectAttempts?: number;
  reconnect?: boolean;
  /** Timer injection so connection ladders stay deterministic in tests. */
  schedule?: (callback: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

export interface RelayClient {
  readonly status: RelayStatus;
  url(): string;
  send(text: string): void;
  close(): void;
  attempts(): number;
  /** Resolves once the socket is open (or rejects if it can never open). */
  opened(): Promise<void>;
}

const DEFAULT_BACKOFF_MS = [1000, 3000];
const DEFAULT_MAX_ATTEMPTS = 10;

export function createRelayClient(options: RelayClientOptions): RelayClient {
  const role: RelayRole = options.role ?? "mac";
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  const maxAttempts = options.maxReconnectAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const schedule = options.schedule ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const cancel = options.cancel ?? ((handle: unknown) => clearTimeout(handle as never));
  const url = buildRelaySocketUrl(options.relayUrl, options.sessionId, role);
  const headers = buildMacRelayHeaders({ sessionId: options.sessionId, ...(options.registration ?? {}) });

  let status: RelayStatus = "idle";
  let socket: RelaySocketLike | null = null;
  let closedByCaller = false;
  let attemptCount = 0;
  let reconnectTimer: unknown = null;
  let queue: string[] = [];
  const openWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

  function settleOpenWaiters(error?: Error): void {
    for (const waiter of openWaiters.splice(0)) {
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
  }

  async function start(): Promise<void> {
    if (closedByCaller) return;
    status = attemptCount === 0 ? "connecting" : "reconnecting";
    const current = ++attemptCount;
    let connection: RelaySocketLike;
    try {
      connection = await options.connector(url, headers);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      options.onError?.(failure);
      handleDrop(current, null, failure);
      return;
    }
    if (closedByCaller) {
      await safeClose(connection);
      return;
    }
    socket = connection;
    status = "open";
    options.onOpen?.();
    settleOpenWaiters();
    void pump(current, connection);
  }

  async function pump(generation: number, connection: RelaySocketLike): Promise<void> {
    flushQueue(connection);
    while (!closedByCaller && socket === connection) {
      let message: string | Uint8Array | null;
      try {
        message = await connection.read();
      } catch (error) {
        if (socket !== connection) return;
        const failure = error instanceof Error ? error : new Error(String(error));
        options.onError?.(failure);
        handleDrop(generation, connection.closeCode, failure);
        return;
      }
      if (message === null) {
        if (socket !== connection) return;
        handleDrop(generation, connection.closeCode, null);
        return;
      }
      const text = typeof message === "string" ? message : fromUtf8(message);
      if (text) options.onMessage(text);
    }
  }

  function handleDrop(
    generation: number,
    closeCode: number | null,
    error: Error | null,
  ): void {
    const stale = generation !== attemptCount;
    socket = null;
    if (closedByCaller) {
      status = "closed";
      options.onClose?.("closed", closeCode);
      return;
    }
    if (stale) return;
    const reason = error && closeCode === null ? "transport_error" : classifyRelayClose(closeCode);
    options.onClose?.(reason, closeCode);
    if (!shouldReconnectAfterClose(reason) || (options.reconnect ?? true) === false) {
      status = "closed";
      settleOpenWaiters(error ?? new Error(`Relay connection closed (${reason}).`));
      return;
    }
    if (attemptCount >= maxAttempts) {
      status = "closed";
      settleOpenWaiters(new Error("Relay reconnect attempts exhausted."));
      return;
    }
    status = "reconnecting";
    const delay = backoff[Math.min(attemptCount - 1, backoff.length - 1)];
    reconnectTimer = schedule(() => {
      reconnectTimer = null;
      void start();
    }, delay);
  }

  function flushQueue(connection: RelaySocketLike): void {
    if (!queue.length) return;
    const pending = queue;
    queue = [];
    for (const message of pending) {
      connection.write(message).catch((error: unknown) => {
        options.onError?.(error instanceof Error ? error : new Error(String(error)));
        queue.push(message);
      });
    }
  }

  async function safeClose(connection: RelaySocketLike): Promise<void> {
    try {
      await connection.close(1000, "bridge shutting down");
    } catch {
      // Already gone.
    }
  }

  void start();

  return {
    get status() {
      return status;
    },
    url() {
      return url;
    },
    send(text: string) {
      if (socket && status === "open") {
        socket.write(text).catch((error: unknown) => {
          options.onError?.(error instanceof Error ? error : new Error(String(error)));
          queue.push(text);
        });
        return;
      }
      queue.push(text);
    },
    close() {
      closedByCaller = true;
      if (reconnectTimer !== null) {
        cancel(reconnectTimer);
        reconnectTimer = null;
      }
      const current = socket;
      socket = null;
      status = "closed";
      settleOpenWaiters(new Error("Relay client closed."));
      if (current) void safeClose(current);
    },
    attempts() {
      return attemptCount;
    },
    opened() {
      if (status === "open") return Promise.resolve();
      if (status === "closed") return Promise.reject(new Error("Relay client is closed."));
      return new Promise<void>((resolve, reject) => {
        openWaiters.push({ resolve, reject });
      });
    },
  };
}
