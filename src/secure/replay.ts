// Bridge outbound replay buffer.
//
// The bridge runs as a long-lived desktop app while the phone socket is flaky.
// Every application message gets a process-local sequence number, is encrypted
// only when the socket is live, and is replayed from the phone's last acked
// cursor after a reconnect. Sequence numbers restart with each process, so an
// explicit replay epoch detects overlap that numeric cursors cannot.

import {
  MAX_BRIDGE_OUTBOUND_BYTES,
  MAX_BRIDGE_OUTBOUND_MESSAGES,
} from "./protocol";

export interface OutboundEntry {
  bridgeOutboundSeq: number;
  payloadText: string;
  sizeBytes: number;
}

export interface ReplayGap {
  expectedBridgeOutboundSeq: number;
  firstAvailableBridgeOutboundSeq: number;
  lastDiscardedBridgeOutboundSeq: number;
}

export interface ReplayFrame {
  bridgeOutboundSeq: number;
  payloadText: string;
  replayed: boolean;
}

export interface ReplayResult {
  reset: { resetBridgeOutboundSeqTo: number; bridgeReplayEpoch: string } | null;
  gap: ReplayGap | null;
  frames: ReplayFrame[];
  /** True when at least one frame is historical backlog and a completion marker is required. */
  completedMarker: boolean;
  /** Cursor the bridge considers relayed after this replay. */
  cursor: number;
}

export function replayTagPayload(payloadText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadText);
  } catch {
    return payloadText;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return payloadText;
  const message = parsed as { method?: unknown; id?: unknown; params?: unknown };
  if (typeof message.method !== "string" || message.id !== undefined) return payloadText;
  if (!message.params || typeof message.params !== "object" || Array.isArray(message.params)) return payloadText;
  (message.params as Record<string, unknown>).remodexReplayedEvent = true;
  return JSON.stringify(message);
}

export class OutboundReplayBuffer {
  private entries: OutboundEntry[] = [];
  private bytes = 0;
  private seq = 1;
  private readonly epoch: string;
  private readonly maxMessages: number;
  private readonly maxBytes: number;

  constructor(
    epoch: string,
    options: { maxMessages?: number; maxBytes?: number } = {},
  ) {
    this.epoch = epoch;
    this.maxMessages = options.maxMessages ?? MAX_BRIDGE_OUTBOUND_MESSAGES;
    this.maxBytes = options.maxBytes ?? MAX_BRIDGE_OUTBOUND_BYTES;
  }

  get replayEpoch(): string {
    return this.epoch;
  }

  get nextSeq(): number {
    return this.seq;
  }

  get size(): number {
    return this.entries.length;
  }

  get byteSize(): number {
    return this.bytes;
  }

  snapshot(): OutboundEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  reset(): void {
    this.entries = [];
    this.bytes = 0;
    this.seq = 1;
  }

  enqueue(payloadText: string): OutboundEntry {
    const entry: OutboundEntry = {
      bridgeOutboundSeq: this.seq,
      payloadText,
      sizeBytes: new TextEncoder().encode(payloadText).length,
    };
    this.seq += 1;
    this.entries.push(entry);
    this.bytes += entry.sizeBytes;
    this.trim();
    return entry;
  }

  private trim(): void {
    while (
      this.entries.length > this.maxMessages
      || this.bytes > this.maxBytes
    ) {
      const removed = this.entries.shift();
      if (!removed) break;
      this.bytes = Math.max(0, this.bytes - removed.sizeBytes);
    }
  }

  entriesAfter(cursor: number): OutboundEntry[] {
    return this.entries.filter((entry) => entry.bridgeOutboundSeq > cursor);
  }

  entriesAfterIncludingSession(cursor: number, firstOutboundSeq: number): OutboundEntry[] {
    return this.entries.filter((entry) => (
      entry.bridgeOutboundSeq > cursor || entry.bridgeOutboundSeq >= firstOutboundSeq
    ));
  }

  gapAfter(cursor: number, firstOutboundSeq: number): ReplayGap | null {
    const firstUnapplied = this.entries.find((entry) => entry.bridgeOutboundSeq > cursor);
    if (!firstUnapplied || firstUnapplied.bridgeOutboundSeq <= cursor + 1) return null;
    const lastAvailable = this.entries[this.entries.length - 1]?.bridgeOutboundSeq
      ?? firstUnapplied.bridgeOutboundSeq;
    const historicalBoundary = (firstOutboundSeq || firstUnapplied.bridgeOutboundSeq) - 1;
    const lastDiscarded = firstUnapplied.bridgeOutboundSeq <= historicalBoundary
      ? historicalBoundary
      : lastAvailable;
    return {
      expectedBridgeOutboundSeq: cursor + 1,
      firstAvailableBridgeOutboundSeq: firstUnapplied.bridgeOutboundSeq,
      lastDiscardedBridgeOutboundSeq: Math.max(cursor, lastDiscarded),
    };
  }

  /**
   * Builds the replay plan for a phone resume request.
   *
   * `cursor` is the last bridge outbound sequence the phone already applied,
   * `firstOutboundSeq` the first sequence produced by the current secure session.
   */
  planReplay(
    cursor: number,
    { firstOutboundSeq, phoneReplayEpoch }: { firstOutboundSeq: number; phoneReplayEpoch: string },
  ): ReplayResult {
    const needsReset = phoneReplayEpoch !== this.epoch || cursor >= this.seq;
    const effectiveCursor = needsReset ? Math.max(0, firstOutboundSeq - 1) : cursor;
    let entries = this.entriesAfterIncludingSession(effectiveCursor, firstOutboundSeq);
    const gap = this.gapAfter(effectiveCursor, firstOutboundSeq);
    let completedMarker = false;

    if (gap) {
      entries = entries.filter((entry) => entry.bridgeOutboundSeq > gap.lastDiscardedBridgeOutboundSeq);
      completedMarker = true;
    }

    const frames: ReplayFrame[] = [];
    for (const entry of entries) {
      const historical = entry.bridgeOutboundSeq < firstOutboundSeq;
      frames.push({
        bridgeOutboundSeq: entry.bridgeOutboundSeq,
        payloadText: historical ? replayTagPayload(entry.payloadText) : entry.payloadText,
        replayed: historical,
      });
      if (historical) completedMarker = true;
    }

    return {
      reset: needsReset
        ? { resetBridgeOutboundSeqTo: effectiveCursor, bridgeReplayEpoch: this.epoch }
        : null,
      gap,
      frames,
      completedMarker,
      cursor: frames.length
        ? frames[frames.length - 1].bridgeOutboundSeq
        : effectiveCursor,
    };
  }
}
