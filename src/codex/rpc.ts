// JSON-RPC 2.0 peer used between the bridge and `codex app-server`.
//
// Codex writes newline-delimited JSON on stdout and accepts the same on stdin.
// Requests may carry string ids (the bridge reserves a `bridge-managed-` prefix
// for the ones it issues itself) or numeric ids that come straight from the
// phone and must be echoed back untouched.

import { isJsonObject, parseJsonObject, type JsonObject, type JsonValue } from "../core/json";
import { randomId } from "../core/encoding";

export const BRIDGE_MANAGED_REQUEST_ID_PREFIX = "bridge-managed-";
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
export const JSONRPC_INTERNAL_ERROR = -32000;

export interface RpcErrorPayload {
  code: number;
  message: string;
  data?: JsonValue;
}

export interface RpcEnvelope {
  jsonrpc?: JsonValue;
  id?: JsonValue;
  method?: JsonValue;
  params?: JsonValue;
  result?: JsonValue;
  error?: JsonValue;
  [key: string]: JsonValue | undefined;
}

export type RpcRequestId = string | number;

export class RpcRequestError extends Error {
  readonly code: number;
  readonly data?: JsonValue;

  constructor(payload: RpcErrorPayload) {
    super(payload.message);
    this.name = "RpcRequestError";
    this.code = payload.code;
    this.data = payload.data;
  }
}

export interface RpcPeerOptions {
  /** Writes one framed message to the transport. */
  send: (message: string) => void;
  /** Clock injection for tests. */
  now?: () => number;
  /** Schedules a timeout and returns a cancel handle. */
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  defaultTimeoutMs?: number;
  /** Prefix for ids this peer mints. */
  idPrefix?: string;
}

interface PendingRequest {
  method: string;
  resolve: (value: JsonValue) => void;
  reject: (error: Error) => void;
  timer: unknown;
}

export interface RpcPeer {
  request(method: string, params?: JsonValue, options?: { timeoutMs?: number; id?: RpcRequestId }): Promise<JsonValue>;
  notify(method: string, params?: JsonValue): void;
  /** Feeds one raw line; returns true when it was a valid envelope. */
  handleIncoming(line: string): boolean;
  onNotification(handler: (envelope: RpcEnvelope) => void): void;
  onServerRequest(handler: (request: RpcEnvelope) => void): void;
  pendingCount(): number;
  rejectAll(error: Error): void;
}

/** Builds a JSON-RPC request envelope. */
export function buildRequestEnvelope(id: RpcRequestId, method: string, params?: JsonValue): RpcEnvelope {
  const envelope: RpcEnvelope = { jsonrpc: "2.0", id, method };
  if (params !== undefined) envelope.params = params;
  return envelope;
}

/** Builds a JSON-RPC success response envelope. */
export function buildResultEnvelope(id: JsonValue, result: JsonValue): RpcEnvelope {
  return { jsonrpc: "2.0", id, result };
}

/** Builds a JSON-RPC error response envelope. */
export function buildErrorEnvelope(id: JsonValue, code: number, message: string, data?: JsonValue): RpcEnvelope {
  const error: JsonObject = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

/** Normalizes an `error` member into a payload, tolerating partial shapes. */
export function parseRpcError(value: unknown, fallbackMessage = "Request failed."): RpcErrorPayload {
  if (!isJsonObject(value)) return { code: JSONRPC_INTERNAL_ERROR, message: fallbackMessage };
  const code = typeof value.code === "number" ? value.code : JSONRPC_INTERNAL_ERROR;
  const message = typeof value.message === "string" && value.message.trim() ? value.message : fallbackMessage;
  return { code, message, data: value.data };
}

export function createRpcPeer(options: RpcPeerOptions): RpcPeer {
  const timeoutImpl = options.setTimeout ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimeoutImpl = options.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as never));
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const idPrefix = options.idPrefix ?? BRIDGE_MANAGED_REQUEST_ID_PREFIX;
  const pending = new Map<string, PendingRequest>();
  let notificationHandler: ((envelope: RpcEnvelope) => void) | null = null;
  let serverRequestHandler: ((request: RpcEnvelope) => void) | null = null;
  let requestSeq = 0;

  function settle(id: RpcRequestId, envelope: RpcEnvelope): boolean {
    const key = String(id);
    const waiter = pending.get(key);
    if (!waiter) return false;
    pending.delete(key);
    clearTimeoutImpl(waiter.timer);
    if ("error" in envelope) {
      waiter.reject(new RpcRequestError(parseRpcError(envelope.error, `Codex request failed: ${waiter.method}`)));
    } else {
      waiter.resolve(envelope.result ?? null);
    }
    return true;
  }

  return {
    request(method, params, requestOptions = {}) {
      const id = requestOptions.id ?? `${idPrefix}${randomId(16)}-${(requestSeq += 1)}`;
      const timeoutMs = requestOptions.timeoutMs ?? defaultTimeoutMs;
      return new Promise<JsonValue>((resolve, reject) => {
        pending.set(String(id), { method, resolve, reject, timer: null });
        const timer = timeoutImpl(() => {
          pending.delete(String(id));
          reject(new Error(`Codex request timed out: ${method}`));
        }, timeoutMs);
        const waiter = pending.get(String(id));
        if (waiter) waiter.timer = timer;
        try {
          options.send(JSON.stringify(buildRequestEnvelope(id, method, params)));
        } catch (error) {
          pending.delete(String(id));
          clearTimeoutImpl(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },

    notify(method, params) {
      const envelope: RpcEnvelope = { jsonrpc: "2.0", method };
      if (params !== undefined) envelope.params = params;
      options.send(JSON.stringify(envelope));
    },

    handleIncoming(line) {
      const envelope = parseJsonObject(line);
      if (!envelope) return false;
      const hasId = envelope.id !== undefined && envelope.id !== null;
      const hasMethod = typeof envelope.method === "string";
      if (hasId && ("result" in envelope || "error" in envelope)) {
        settle(envelope.id as RpcRequestId, envelope);
        return true;
      }
      if (hasMethod && hasId) {
        // Codex's own request (approvals, user-input prompts) — the bridge answers
        // these with a response envelope bearing the same id.
        serverRequestHandler?.(envelope);
        return true;
      }
      if (hasMethod) {
        notificationHandler?.(envelope);
        return true;
      }
      return false;
    },

    onNotification(handler) {
      notificationHandler = handler;
    },

    onServerRequest(handler) {
      serverRequestHandler = handler;
    },

    pendingCount() {
      return pending.size;
    },

    rejectAll(error) {
      for (const [key, waiter] of Array.from(pending.entries())) {
        pending.delete(key);
        clearTimeoutImpl(waiter.timer);
        waiter.reject(error);
      }
    },
  };
}
