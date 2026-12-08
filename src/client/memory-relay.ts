// An in-process relay, for tests and for the "loopback" dev mode.
//
// The production relay is the Node service in `remodex-main/relay` (nsh has no
// listener API). This fake speaks the same wire contract per session id: frames
// are opaque strings, the first `iphone` connection without a `mac` gets closed
// with 4002, and a second `mac` connection for the same session replaces the
// first with 4001. Sessions are independent, so one relay can serve a phone
// that drives several Macs.

import type { RelayConnector, RelaySocketLike } from "../relay/client";

export interface MemoryRelay {
  connector: RelayConnector;
  /** Frames delivered to the phone, in order (test introspection). */
  toPhone: string[];
  /** Frames delivered to the mac, in order. */
  toMac: string[];
  closePhone(code: number, reason: string): void;
  closeMac(code: number, reason: string): void;
  phoneOnline(): boolean;
  macOnline(): boolean;
}

class MemorySocket implements RelaySocketLike {
  closeCode: number | null = null;
  closeReason: string | null = null;
  private inbox: string[] = [];
  private waiter: (() => void) | null = null;
  private closed = false;
  readonly role: "mac" | "iphone";
  readonly sessionId: string;

  constructor(
    private readonly relay: MemoryRelayState,
    role: "mac" | "iphone",
    sessionId: string,
  ) {
    this.role = role;
    this.sessionId = sessionId;
  }

  async write(data: string): Promise<void> {
    if (this.closed) return;
    if (this.role === "iphone") {
      this.relay.toMac.push(data);
      this.relay.deliver(this.sessionId, "mac", data);
    } else {
      this.relay.toPhone.push(data);
      this.relay.deliver(this.sessionId, "iphone", data);
    }
  }

  read(): Promise<string | Uint8Array | null> {
    if (this.inbox.length > 0) return Promise.resolve(this.inbox.shift() as string);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.waiter = () => {
        this.waiter = null;
        if (this.inbox.length > 0) resolve(this.inbox.shift() as string);
        else resolve(null);
      };
    });
  }

  async close(code?: number, reason?: string): Promise<void> {
    this.closed = true;
    this.closeCode = code ?? 1000;
    this.closeReason = reason ?? "";
    this.relay.forget(this.sessionId, this.role, this);
    this.wake();
  }

  push(frame: string): void {
    this.inbox.push(frame);
    this.wake();
  }

  shutdownByPeer(code: number, reason: string): void {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    this.wake();
  }

  private wake(): void {
    if (this.waiter) this.waiter();
  }
}

type RelaySession = { mac: MemorySocket | null; iphone: MemorySocket | null };
interface MemoryRelayState {
  toPhone: string[];
  toMac: string[];
  sessions: Map<string, RelaySession>;
  deliver(sessionId: string, role: "mac" | "iphone", frame: string): void;
  forget(sessionId: string, role: "mac" | "iphone", socket: MemorySocket): void;
}

/** The session id a relay socket URL names, defaulting to one shared session. */
export function relaySessionIdOf(url: string): string {
  const match = /\/relay\/([^/?#]+)/.exec(url);
  if (!match) return "default";
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function createMemoryRelay(): MemoryRelay {
  const state: MemoryRelayState = {
    toPhone: [],
    toMac: [],
    sessions: new Map<string, RelaySession>(),
    deliver(sessionId, role, frame) {
      const session = state.sessions.get(sessionId);
      const target = session ? (role === "mac" ? session.mac : session.iphone) : null;
      if (target) target.push(frame);
    },
    forget(sessionId, role, socket) {
      const session = state.sessions.get(sessionId);
      if (!session) return;
      if (session[role] === socket) session[role] = null;
      if (!session.mac && !session.iphone) state.sessions.delete(sessionId);
    },
  };

  const relay: MemoryRelay = {
    toPhone: state.toPhone,
    toMac: state.toMac,
    connector: async (url, headers) => {
      const role = (headers["x-role"] ?? "") === "iphone" ? "iphone" : "mac";
      const sessionId = relaySessionIdOf(url);
      const existing = state.sessions.get(sessionId);
      if (role === "iphone" && !existing?.mac) {
        // The relay refuses phones that cannot find an online Mac.
        const socket = new MemorySocket(state, "iphone", sessionId);
        socket.shutdownByPeer(4002, "SESSION_UNAVAILABLE");
        return socket;
      }
      if (role === "mac" && existing?.mac) {
        existing.mac.shutdownByPeer(4001, "MAC_REPLACED");
      }
      if (role === "iphone" && existing?.iphone) {
        existing.iphone.shutdownByPeer(4003, "IPHONE_REPLACED");
      }
      const session = existing ?? { mac: null, iphone: null };
      state.sessions.set(sessionId, session);
      const socket = new MemorySocket(state, role, sessionId);
      session[role] = socket;
      return socket;
    },
    closePhone(code, reason) {
      for (const session of state.sessions.values()) session.iphone?.shutdownByPeer(code, reason);
    },
    closeMac(code, reason) {
      for (const session of state.sessions.values()) session.mac?.shutdownByPeer(code, reason);
    },
    phoneOnline() {
      return anySocket(state, "iphone");
    },
    macOnline() {
      return anySocket(state, "mac");
    },
  };

  // `closePhone`/`closeMac` are typed on the interface; the sockets update the
  // online flags by removing themselves from their session.
  return relay;
}

function anySocket(state: MemoryRelayState, role: "mac" | "iphone"): boolean {
  for (const session of state.sessions.values()) {
    if (session[role]) return true;
  }
  return false;
}
