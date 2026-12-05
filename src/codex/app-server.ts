// Typed client for `codex app-server`.
//
// The bridge is a thin, faithful proxy: phone requests that Codex can answer are
// forwarded verbatim, while a few bridge-owned operations (initialize, thread
// reads for history rebuilds) are issued here with reserved ids.

import type { JsonObject, JsonValue } from "../core/json";
import { asString, getPath, parseJsonObject } from "../core/json";
import { randomId } from "../core/encoding";
import {
  createRpcPeer,
  type RpcEnvelope,
  type RpcPeer,
  type RpcRequestId,
  type RpcRequestError,
} from "./rpc";
import type { CodexTransport } from "./transport";

export const REMODEX_CLIENT_NAME = "remodex";

export interface ThreadSummary {
  id: string;
  title: string;
  preview: string;
  cwd: string;
  createdAt: number | null;
  updatedAt: number | null;
  raw: JsonObject;
}

export interface AppServerClientOptions {
  transport: CodexTransport;
  clientVersion?: string;
  /** Called for every Codex notification (no id, has method). */
  onNotification?: (envelope: RpcEnvelope) => void;
  /** Called for every Codex request awaiting a bridge/phone answer. */
  onServerRequest?: (envelope: RpcEnvelope) => void;
  onTransportError?: (error: Error) => void;
  onExit?: (code: number | null, signal: string | null) => void;
  /** Set for endpoint transports: the bridge initializes socket-scoped sessions. */
  initialize?: boolean;
  requestTimeoutMs?: number;
}

export interface AppServerClient {
  readonly peer: RpcPeer;
  readonly transport: CodexTransport;
  /** Resolves once the process is running and (optionally) initialized. */
  ready(): Promise<void>;
  request(method: string, params?: JsonValue, options?: { timeoutMs?: number; id?: RpcRequestId }): Promise<JsonValue>;
  notify(method: string, params?: JsonValue): void;
  /** Forwards a phone-originated request and echoes its original id. */
  forward(envelope: JsonObject): Promise<JsonValue>;
  respond(id: JsonValue, result: JsonValue): void;
  respondError(id: JsonValue, message: string, code?: number): void;
  listThreads(params?: JsonObject): Promise<ThreadSummary[]>;
  readThread(threadId: string): Promise<JsonObject | null>;
  startThread(params: JsonObject): Promise<JsonObject | null>;
  resumeThread(threadId: string): Promise<JsonObject | null>;
  startTurn(threadId: string, params?: JsonObject): Promise<JsonObject | null>;
  interruptTurn(threadId: string, turnId?: string): Promise<JsonValue>;
  readAccount(): Promise<JsonObject | null>;
  shutdown(): void;
}

function toThreadSummary(thread: JsonObject): ThreadSummary {
  return {
    id: asString(thread.id),
    title: asString(thread.title) || asString(thread.name),
    preview: asString(thread.preview),
    cwd: asString(thread.cwd),
    createdAt: null,
    updatedAt: null,
    raw: thread,
  };
}

export function createAppServerClient(options: AppServerClientOptions): AppServerClient {
  const { transport } = options;
  const peer = createRpcPeer({
    send: (message) => transport.send(message),
    defaultTimeoutMs: options.requestTimeoutMs ?? 20_000,
  });
  const readyWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  let started = false;
  let ready = !options.initialize;
  let failed: Error | null = null;
  let closed = false;

  peer.onNotification((envelope) => options.onNotification?.(envelope));
  peer.onServerRequest((envelope) => options.onServerRequest?.(envelope));

  transport.onMessage((line) => {
    peer.handleIncoming(line);
  });
  transport.onError((error) => {
    failed = error;
    peer.rejectAll(error);
    for (const waiter of readyWaiters.splice(0)) waiter.reject(error);
    options.onTransportError?.(error);
  });
  transport.onClose((code, signal) => {
    closed = true;
    peer.rejectAll(new Error(`Codex transport closed (${code ?? "no code"}${signal ? `, ${signal}` : ""})`));
    for (const waiter of readyWaiters.splice(0)) {
      waiter.reject(new Error("Codex transport closed before it became ready."));
    }
    options.onExit?.(code, signal);
  });
  transport.onStarted(() => {
    if (started) return;
    started = true;
    if (!options.initialize) {
      ready = true;
      for (const waiter of readyWaiters.splice(0)) waiter.resolve();
      return;
    }
    void (async () => {
      try {
        await peer.request("initialize", {
          clientInfo: { name: REMODEX_CLIENT_NAME, version: options.clientVersion ?? "0.0.0" },
          capabilities: { experimentalApi: true },
        });
        peer.notify("initialized");
        ready = true;
        for (const waiter of readyWaiters.splice(0)) waiter.resolve();
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        failed = failure;
        for (const waiter of readyWaiters.splice(0)) waiter.reject(failure);
        options.onTransportError?.(failure);
      }
    })();
  });

  async function readyPromise(): Promise<void> {
    if (ready) return;
    if (failed) throw failed;
    if (closed) throw new Error("Codex transport closed before it became ready.");
    await new Promise<void>((resolve, reject) => {
      readyWaiters.push({ resolve, reject });
    });
  }

  const client: AppServerClient = {
    peer,
    transport,

    ready: readyPromise,

    async request(method, params, requestOptions) {
      await readyPromise();
      return peer.request(method, params, requestOptions);
    },

    notify(method, params) {
      peer.notify(method, params);
    },

    async forward(envelope) {
      const method = asString(envelope.method);
      if (!method) throw new Error("Forwarded message has no method.");
      const id = (envelope.id as RpcRequestId | undefined) ?? `${REMODEX_CLIENT_NAME}-${randomId(16)}`;
      return peer.request(method, envelope.params, { id });
    },

    respond(id, result) {
      transport.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    },

    respondError(id, message, code) {
      transport.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code: code ?? -32000, message } }));
    },

    async listThreads(params) {
      const result = await client.request("thread/list", params ?? {});
      const threads = getPath(result, "threads");
      const data = getPath(result, "data");
      const list = Array.isArray(threads) ? threads : Array.isArray(data) ? data : [];
      return list
        .map((entry) => parseJsonObject(JSON.stringify(entry)))
        .filter((entry): entry is JsonObject => Boolean(entry) && Boolean(asString(entry?.id)))
        .map(toThreadSummary);
    },

    async readThread(threadId) {
      const result = await client.request("thread/read", { threadId });
      return parseJsonObject(JSON.stringify(getPath(result, "thread") ?? result));
    },

    async startThread(params) {
      const result = await client.request("thread/start", params);
      return parseJsonObject(JSON.stringify(getPath(result, "thread") ?? result));
    },

    async resumeThread(threadId) {
      const result = await client.request("thread/resume", { threadId });
      return parseJsonObject(JSON.stringify(getPath(result, "thread") ?? result));
    },

    async startTurn(threadId, params) {
      const result = await client.request("turn/start", { threadId, ...(params ?? {}) });
      return parseJsonObject(JSON.stringify(getPath(result, "turn") ?? result));
    },

    async interruptTurn(threadId, turnId) {
      const params: JsonObject = { threadId };
      if (turnId) params.turnId = turnId;
      return client.request("turn/interrupt", params);
    },

    async readAccount() {
      const result = await client.request("account/read", {});
      return parseJsonObject(JSON.stringify(result));
    },

    shutdown() {
      peer.rejectAll(new Error("Bridge is shutting down."));
      transport.shutdown();
    },
  };

  return client;
}

export type { RpcRequestError };
