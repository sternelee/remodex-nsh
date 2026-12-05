// The relay connector for hosts whose `websocket`/`fetch` bindings are missing (iOS, Android):
// the Rust core owns the sockets, the UI polls them. Same wire behaviour as the host bindings.

import { Http, Socket } from "remodex-native";
import type { RelayConnector, RelaySocketLike } from "./client";
import type { HttpPost, HttpResponseLike } from "./trusted-session";

export interface NativeSocketLike {
  connect(url: string, headers: string[]): boolean;
  poll(timeoutMs: number): string | null;
  send(text: string): boolean;
  close(code: number, reason: string): void;
  isOpen(): boolean;
}

export interface NativeConnectorOptions {
  /** How long one `poll` may block; the read loop sleeps this long between attempts. */
  pollMs?: number;
  /** Builds a socket; tests inject a fake, the app uses the Rust class. */
  openSocket?: () => NativeSocketLike;
  /** Awaitable sleep so tests can run without real timers. */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_POLL_MS = 15;

/** `headers` are `Name: value` strings; the relay only needs `x-role`. */
export function headerLines(headers: Record<string, string> | undefined): string[] {
  if (!headers) return [];
  return Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
}

export function createNativeRelayConnector(options: NativeConnectorOptions = {}): RelayConnector {
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const openSocket =
    options.openSocket ??
    (() => new Socket() as unknown as NativeSocketLike);

  return async (url: string, headers?: Record<string, string>): Promise<RelaySocketLike> => {
    const socket = openSocket();
    if (!socket.connect(url, headerLines(headers))) {
      throw new Error(`Relay connection failed: ${url}`);
    }
    let closed = false;
    let closeCode: number | null = null;
    let closeReason: string | null = null;

    const finish = (code: number, reason: string): void => {
      if (closed) return;
      closed = true;
      closeCode = code;
      closeReason = reason;
    };

    return {
      async write(data: string): Promise<void> {
        if (!socket.send(data)) {
          finish(1006, "socket closed");
          throw new Error("Relay socket closed");
        }
      },
      async read(): Promise<string | Uint8Array | null> {
        while (!closed) {
          // Non-blocking poll: the Rust read timeout bounds one syscall (about 1 ms), then the
          // await below yields. An idle encrypted link therefore never parks the render loop.
          const text = socket.poll(0);
          if (typeof text === "string") return text;
          if (!socket.isOpen()) {
            finish(closeCode ?? 1000, closeReason ?? "closed");
            return null;
          }
          await sleep(pollMs);
        }
        return null;
      },
      async close(code?: number, reason?: string): Promise<void> {
        const resolved = typeof code === "number" ? code : 1000;
        socket.close(resolved, reason ?? "");
        finish(resolved, reason ?? "");
      },
      get closeCode(): number | null {
        return closeCode;
      },
      get closeReason(): string | null {
        return closeReason;
      },
    };
  };
}

export interface NativeHttpOptions {
  /** `Net.post` from the Rust core. */
  post?: (url: string, headers: string[], body: string) => string;
}

/** Trusted-session resolve through the Rust core: `"<status>\n<body>"`. */
export function createNativeHttpPost(options: NativeHttpOptions = {}): HttpPost {
  const post = options.post ?? ((url: string, headers: string[], body: string) => netPost(url, headers, body));
  return async (url: string, payload: unknown): Promise<HttpResponseLike> => {
    const reply = post(url, ["content-type: application/json"], JSON.stringify(payload));
    const newline = reply.indexOf("\n");
    const status = Number(newline < 0 ? reply : reply.slice(0, newline));
    const text = newline < 0 ? "" : reply.slice(newline + 1);
    let body: unknown = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = { message: text };
    }
    return { status: Number.isFinite(status) ? status : 0, body: body as HttpResponseLike["body"] };
  };
}

/** The Rust `Http` class: HTTPS on every host, including iOS where `fetch` is absent. */
function netPost(url: string, headers: string[], body: string): string {
  return new Http().post(url, headers, body);
}
