import { projectLiveShareMessage } from '@canopy/core-runtime/node/live-share/transcript-projection';
import type { CoreChatEventsItem } from '@canopy/protocol/canopy-core';
import { desktopChatReader } from '../canopy-runtime/desktop-runtime-identity';

export const LIVE_SHARE_OWNER_ACTIVITY_READER = desktopChatReader(
  'live-share-activity',
);

export const LIVE_SHARE_ACTIVITY_REPORT_INTERVAL_MS = 15_000;
const REOPEN_FIRST_MS = 2_000;
const REOPEN_MAX_MS = 60_000;
const REPLAY_SLACK_MS = 1_000;
const COUNTED_MESSAGES_MAX = 2_000;
export const LIVE_SHARE_ACTIVITY_UNSUPPORTED_RETRY_MS = 10 * 60_000;
export interface LiveShareActivityEntry {
  readonly shareId: string;
  readonly projectId: string;
  readonly entryId: string;
}

export interface LiveShareOwnerActivityOptions {
  readonly shares: () => readonly LiveShareActivityEntry[];
  readonly watch: (
    entry: LiveShareActivityEntry,
    onItem: (item: CoreChatEventsItem) => void,
    onEnd: () => void,
  ) => Promise<() => void>;
  readonly touch: (shareId: string) => Promise<boolean>;
  readonly unsupported?: (error: unknown) => boolean;
  readonly log?: (message: string, details?: unknown) => void;
  readonly now?: () => number;
  readonly intervalMs?: number;
}

function liveShareActivityIn(
  item: CoreChatEventsItem,
  counted: Map<string, number>,
  since: number,
): boolean {
  let fresh = false;
  for (const change of item.changes) {
    const messages =
      change.type === 'message.upserted'
        ? [change.message]
        : change.type === 'messages.replaced'
          ? change.messages
          : [];
    for (const message of messages) {
      if (message.timestamp < since) continue;
      const key = JSON.stringify([change.chatId, message.id]);
      const blocks = message.blocks.length;
      const countedBlocks = counted.get(key);
      if (countedBlocks !== undefined && blocks <= countedBlocks) continue;
      if (projectLiveShareMessage(message) === null) continue;
      counted.delete(key);
      counted.set(key, blocks);
      fresh = true;
      if (counted.size > COUNTED_MESSAGES_MAX) {
        const oldest = counted.keys().next();
        if (oldest.done !== true) counted.delete(oldest.value);
      }
    }
  }
  return fresh;
}

interface Watched {
  readonly entry: LiveShareActivityEntry;
  readonly openedAt: number;
  close: (() => void) | null;
  ended: boolean;
  lastReportAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  owed: boolean;
  readonly counted: Map<string, number>;
}

export class LiveShareOwnerActivity {
  private readonly watched = new Map<string, Watched>();
  private readonly reopenDelayMs = new Map<string, number>();
  private readonly reopenTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private stopped = false;
  private unsupportedUntil = Number.NEGATIVE_INFINITY;
  private failureLogged: 'unsupported' | 'failed' | null = null;

  constructor(private readonly options: LiveShareOwnerActivityOptions) {}

  sync(): void {
    if (this.stopped) return;
    const wanted = new Map(
      this.options.shares().map((entry) => [entry.shareId, entry]),
    );
    for (const shareId of Array.from(this.watched.keys()))
      if (!wanted.has(shareId)) {
        this.drop(shareId);
        this.reopenDelayMs.delete(shareId);
      }
    for (const shareId of Array.from(this.reopenTimers.keys()))
      if (!wanted.has(shareId)) this.cancelReopen(shareId);
    for (const [shareId, entry] of wanted)
      if (!this.watched.has(shareId) && !this.reopenTimers.has(shareId))
        this.open(entry);
  }

  retryUnsupported(): void {
    this.unsupportedUntil = Number.NEGATIVE_INFINITY;
    this.failureLogged = null;
  }

  stop(): void {
    this.stopped = true;
    for (const shareId of Array.from(this.watched.keys())) this.drop(shareId);
    for (const shareId of Array.from(this.reopenTimers.keys()))
      this.cancelReopen(shareId);
  }

  private open(
    entry: LiveShareActivityEntry,
    carried?: Pick<Watched, 'openedAt' | 'lastReportAt' | 'owed' | 'counted'>,
  ): void {
    const watched: Watched = {
      entry,
      openedAt: carried?.openedAt ?? this.now(),
      close: null,
      ended: false,
      lastReportAt: carried?.lastReportAt ?? Number.NEGATIVE_INFINITY,
      timer: null,
      inFlight: false,
      owed: false,
      counted: carried?.counted ?? new Map<string, number>(),
    };
    this.watched.set(entry.shareId, watched);
    if (carried?.owed === true) this.noted(watched);
    void this.options
      .watch(
        entry,
        (item) => {
          this.reopenDelayMs.delete(entry.shareId);
          const since = watched.openedAt - REPLAY_SLACK_MS;
          if (Date.parse(item.occurredAt) < since) return;
          if (liveShareActivityIn(item, watched.counted, since))
            this.noted(watched);
        },
        () => this.ended(watched),
      )
      .then(
        (close) => {
          if (this.watched.get(entry.shareId) === watched && !watched.ended)
            watched.close = close;
          else close();
        },
        (error: unknown) => {
          this.options.log?.('Live share activity watch unavailable', {
            errorName: error instanceof Error ? error.name : typeof error,
          });
          this.ended(watched);
        },
      );
  }

  private ended(watched: Watched): void {
    const { shareId } = watched.entry;
    if (watched.ended || this.watched.get(shareId) !== watched) return;
    watched.ended = true;
    const carried = {
      openedAt: watched.openedAt,
      lastReportAt: watched.lastReportAt,
      owed: watched.owed,
      counted: watched.counted,
    };
    this.drop(shareId);
    if (this.stopped) return;
    const delay = this.reopenDelayMs.get(shareId) ?? REOPEN_FIRST_MS;
    this.reopenDelayMs.set(shareId, Math.min(delay * 2, REOPEN_MAX_MS));
    const timer = setTimeout(() => {
      this.reopenTimers.delete(shareId);
      if (this.stopped || this.watched.has(shareId)) return;
      const entry = this.options
        .shares()
        .find((share) => share.shareId === shareId);
      if (entry) this.open(entry, carried);
    }, delay);
    timer.unref?.();
    this.reopenTimers.set(shareId, timer);
  }

  private cancelReopen(shareId: string): void {
    const timer = this.reopenTimers.get(shareId);
    if (timer) clearTimeout(timer);
    this.reopenTimers.delete(shareId);
    this.reopenDelayMs.delete(shareId);
  }

  private drop(shareId: string): void {
    const watched = this.watched.get(shareId);
    if (!watched) return;
    this.watched.delete(shareId);
    if (watched.timer) clearTimeout(watched.timer);
    watched.timer = null;
    watched.close?.();
    watched.close = null;
  }

  private failed(error: unknown): void {
    const kind =
      this.options.unsupported?.(error) === true ? 'unsupported' : 'failed';
    if (kind === 'unsupported')
      this.unsupportedUntil =
        this.now() + LIVE_SHARE_ACTIVITY_UNSUPPORTED_RETRY_MS;
    if (this.failureLogged === kind) return;
    this.failureLogged = kind;
    this.options.log?.(
      kind === 'unsupported'
        ? 'Live share activity reports unavailable on this web'
        : 'Live share activity not reported',
      { errorName: error instanceof Error ? error.name : typeof error },
    );
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private interval(): number {
    return this.options.intervalMs ?? LIVE_SHARE_ACTIVITY_REPORT_INTERVAL_MS;
  }

  private noted(watched: Watched): void {
    watched.owed = true;
    if (watched.timer || watched.inFlight) return;
    const wait = watched.lastReportAt + this.interval() - this.now();
    if (wait <= 0) {
      void this.report(watched);
      return;
    }
    this.schedule(watched, wait);
  }

  private schedule(watched: Watched, delayMs: number): void {
    watched.timer = setTimeout(() => {
      watched.timer = null;
      void this.report(watched);
    }, delayMs);
    watched.timer.unref?.();
  }

  private async report(watched: Watched): Promise<void> {
    if (this.watched.get(watched.entry.shareId) !== watched || !watched.owed)
      return;
    watched.owed = false;
    if (this.now() < this.unsupportedUntil) return;
    watched.inFlight = true;
    watched.lastReportAt = this.now();
    try {
      if (!(await this.options.touch(watched.entry.shareId)))
        watched.owed = true;
      this.failureLogged = null;
    } catch (error) {
      this.failed(error);
    } finally {
      watched.inFlight = false;
    }
    if (this.watched.get(watched.entry.shareId) !== watched) return;
    if (watched.owed && !watched.timer) this.schedule(watched, this.interval());
  }
}
