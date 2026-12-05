// An in-process relay, for tests and for the "loopback" dev mode.
//
// The production relay is the Node service in `remodex-main/relay` (nsh has no
// listener API). This fake speaks the same wire contract: frames are opaque
// strings, the first `iphone` connection without a `mac` gets closed with 4002,
// and a second `mac` connection replaces the first with 4001.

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

  constructor(
    private readonly relay: MemoryRelayState,
    private readonly role: "mac" | "iphone",
  ) {}

  async write(data: string): Promise<void> {
    if (this.closed) return;
    if (this.role === "iphone") {
      this.relay.toMac.push(data);
      this.relay.deliver("mac", data);
    } else {
      this.relay.toPhone.push(data);
      this.relay.deliver("iphone", data);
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
    this.relay.forget(this.role, this);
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

interface MemoryRelayState {
  toPhone: string[];
  toMac: string[];
  sockets: { mac: MemorySocket | null; iphone: MemorySocket | null };
  deliver(role: "mac" | "iphone", frame: string): void;
  forget(role: "mac" | "iphone", socket: MemorySocket): void;
}

export function createMemoryRelay(): MemoryRelay {
  const state: MemoryRelayState = {
    toPhone: [],
    toMac: [],
    sockets: { mac: null, iphone: null },
    deliver(role, frame) {
      const target = role === "mac" ? state.sockets.mac : state.sockets.iphone;
      if (target) target.push(frame);
    },
    forget(role, socket) {
      if (role === "mac" && state.sockets.mac === socket) state.sockets.mac = null;
      if (role === "iphone" && state.sockets.iphone === socket) state.sockets.iphone = null;
    },
  };

  const relay: MemoryRelay = {
    toPhone: state.toPhone,
    toMac: state.toMac,
    connector: async (_url, headers) => {
      const role = (headers["x-role"] ?? "") === "iphone" ? "iphone" : "mac";
      if (role === "iphone" && state.sockets.mac === null) {
        // The relay refuses phones that cannot find an online Mac.
        const socket = new MemorySocket(state, "iphone");
        socket.shutdownByPeer(4002, "SESSION_UNAVAILABLE");
        return socket;
      }
      if (role === "mac" && state.sockets.mac) {
        state.sockets.mac.shutdownByPeer(4001, "MAC_REPLACED");
      }
      if (role === "iphone" && state.sockets.iphone) {
        state.sockets.iphone.shutdownByPeer(4003, "IPHONE_REPLACED");
      }
      const socket = new MemorySocket(state, role);
      state.sockets[role] = socket;
      return socket;
    },
    closePhone(code, reason) {
      state.sockets.iphone?.shutdownByPeer(code, reason);
    },
    closeMac(code, reason) {
      state.sockets.mac?.shutdownByPeer(code, reason);
    },
    phoneOnline() {
      return state.sockets.iphone !== null;
    },
    macOnline() {
      return state.sockets.mac !== null;
    },
  };

  // `closePhone`/`closeMac` are typed on the interface; the sockets update the
  // online flags by removing themselves from `state.sockets`.
  return relay;
}
