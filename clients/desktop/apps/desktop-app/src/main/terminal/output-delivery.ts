import type { TerminalOutputEvent } from '@canopy/desktop-shared/types';

export const TERMINAL_OUTPUT_FRAME_MS = 16;
export const TERMINAL_OUTPUT_FRAME_BYTES = 64 * 1024;

interface TerminalOutputDeliveryOptions {
  deliver(event: TerminalOutputEvent): void;
  now(): number;
  setTimer(callback: () => void, delayMs: number): () => void;
}

interface HeldOutput {
  events: TerminalOutputEvent[];
  bytes: number;
  due: number;
}

function merge(events: readonly TerminalOutputEvent[]): TerminalOutputEvent {
  const last = events[events.length - 1];
  if (!last) throw new Error('No terminal output to merge');
  if (events.length === 1) return last;
  const data = new Uint8Array(
    events.reduce((total, event) => total + event.data.length, 0),
  );
  let offset = 0;
  for (const event of events) {
    data.set(event.data, offset);
    offset += event.data.length;
  }
  return { ...last, data };
}

export class TerminalOutputDelivery {
  private readonly held = new Map<string, HeldOutput>();
  private readonly lastSentAt = new Map<string, number>();
  private cancelTimer: (() => void) | null = null;
  private timerDue = Number.POSITIVE_INFINITY;
  private delivering = false;

  constructor(private readonly options: TerminalOutputDeliveryOptions) {}

  push(event: TerminalOutputEvent): void {
    const terminalId = event.terminalId;
    const held = this.held.get(terminalId);
    if (held) {
      held.events.push(event);
      held.bytes += event.data.length;
      if (held.bytes >= TERMINAL_OUTPUT_FRAME_BYTES)
        this.flushTerminal(terminalId);
      return;
    }
    const now = this.options.now();
    const lastSentAt = this.lastSentAt.get(terminalId);
    if (
      lastSentAt === undefined ||
      now - lastSentAt >= TERMINAL_OUTPUT_FRAME_MS
    ) {
      this.deliverNow(event, now);
      return;
    }
    this.held.set(terminalId, {
      events: [event],
      bytes: event.data.length,
      due: lastSentAt + TERMINAL_OUTPUT_FRAME_MS,
    });
    if (event.data.length >= TERMINAL_OUTPUT_FRAME_BYTES) {
      this.flushTerminal(terminalId);
      return;
    }
    this.rearm();
  }

  flushAll(): void {
    if (this.held.size === 0 || this.delivering) return;
    const terminalIds = Array.from(this.held.keys());
    for (const terminalId of terminalIds) this.flushTerminal(terminalId);
  }

  forget(terminalId: string): void {
    this.flushTerminal(terminalId);
    this.lastSentAt.delete(terminalId);
  }

  dispose(): void {
    this.flushAll();
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.timerDue = Number.POSITIVE_INFINITY;
  }

  private flushTerminal(terminalId: string): void {
    const held = this.held.get(terminalId);
    if (!held) return;
    this.held.delete(terminalId);
    this.deliverNow(merge(held.events), this.options.now());
    this.rearm();
  }

  private deliverNow(event: TerminalOutputEvent, now: number): void {
    this.lastSentAt.set(event.terminalId, now);
    this.delivering = true;
    try {
      this.options.deliver(event);
    } finally {
      this.delivering = false;
    }
  }

  private rearm(): void {
    let due = Number.POSITIVE_INFINITY;
    this.held.forEach((held) => {
      due = Math.min(due, held.due);
    });
    if (due === this.timerDue) return;
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.timerDue = due;
    if (due === Number.POSITIVE_INFINITY) return;
    this.cancelTimer = this.options.setTimer(
      () => {
        this.cancelTimer = null;
        this.timerDue = Number.POSITIVE_INFINITY;
        this.flushDue();
      },
      Math.max(0, due - this.options.now()),
    );
  }

  private flushDue(): void {
    const now = this.options.now();
    for (const [terminalId, held] of Array.from(this.held.entries())) {
      if (held.due <= now) this.flushTerminal(terminalId);
    }
    this.rearm();
  }
}
