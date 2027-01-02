import type { CanopyJsonRpcNotification } from '@canopy/protocol/canopy-core';

import { STREAM_BUDGET_BYTES, encodedSize } from './stream-budget';

export const MAX_PENDING_FRAME_BYTES = STREAM_BUDGET_BYTES;

export interface PendingOpen {
  overflowed: boolean;
}

export class PendingFrames {
  private readonly opens = new Set<PendingOpen>();
  private readonly held = new Map<
    string,
    { message: CanopyJsonRpcNotification; bytes: number }[]
  >();
  private bytes = 0;

  begin(): PendingOpen {
    const open = { overflowed: false };
    this.opens.add(open);
    return open;
  }

  settle(
    open: PendingOpen,
    subscriptionId?: string,
  ): CanopyJsonRpcNotification[] {
    if (!this.opens.delete(open)) return [];
    const frames =
      subscriptionId === undefined ? [] : this.take(subscriptionId);
    if (this.opens.size === 0) this.clear();
    return frames;
  }

  hold(subscriptionId: string, message: CanopyJsonRpcNotification): boolean {
    if (this.opens.size === 0) return false;
    const bytes = encodedSize(message);
    if (this.bytes + bytes > MAX_PENDING_FRAME_BYTES) {
      this.opens.forEach((open) => {
        open.overflowed = true;
      });
      this.clear();
      return true;
    }
    this.bytes += bytes;
    const frames = this.held.get(subscriptionId);
    if (frames) frames.push({ message, bytes });
    else this.held.set(subscriptionId, [{ message, bytes }]);
    return true;
  }

  clear(): void {
    this.held.clear();
    this.bytes = 0;
  }

  private take(subscriptionId: string): CanopyJsonRpcNotification[] {
    const frames = this.held.get(subscriptionId) ?? [];
    this.held.delete(subscriptionId);
    return frames.map(({ message, bytes }) => {
      this.bytes -= bytes;
      return message;
    });
  }
}
