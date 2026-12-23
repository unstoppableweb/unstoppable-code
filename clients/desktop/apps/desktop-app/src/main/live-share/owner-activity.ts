import { projectLiveShareMessage } from '@canopy/core-runtime/node/live-share/transcript-projection';
import type { CoreChatEventsItem } from '@canopy/protocol/canopy-core';

/*
 * The owner's side of a viewer's unread dot (CAN-10740). While an entry is
 * shared with someone, its chat events are watched here, and a message a
 * viewer would see (a prompt, a reply, a tool step) reports activity to the
 * web (`core.liveShare.share.touch`), which its viewers' "Shared with you"
 * lists read. The first report of a burst goes at once and the rest at most
 * every 15 seconds, so the web's own 10-second limit never drops one. Only
 * that something happened crosses, never what.
 */

/** Reports of one share's activity are at least this far apart. */
export const LIVE_SHARE_ACTIVITY_REPORT_INTERVAL_MS = 15_000;
/** A watch that ended or failed opens again after this, doubling to a minute. */
const REOPEN_FIRST_MS = 2_000;
const REOPEN_MAX_MS = 60_000;
/**
 * A stream opened with no cursor first replays the entry's last committed
 * batch, which can be hours old: an item that happened this long before the
 * watch opened is history, not activity.
 */
const REPLAY_SLACK_MS = 1_000;
export interface LiveShareActivityEntry {
  readonly shareId: string;
  readonly projectId: string;
  readonly entryId: string;
}

export interface LiveShareOwnerActivityOptions {
  /** This account's shares with someone on them, as the host list says. */
  readonly shares: () => readonly LiveShareActivityEntry[];
  /**
   * Opens the entry's chat events; resolves to its close. `onEnd` runs when
   * the stream ends on its own; it opens again after a backoff.
   */
  readonly watch: (
    entry: LiveShareActivityEntry,
    onItem: (item: CoreChatEventsItem) => void,
    onEnd: () => void,
  ) => Promise<() => void>;
  /** `core.liveShare.share.touch`; false when the web dropped it. */
  readonly touch: (shareId: string) => Promise<boolean>;
  readonly log?: (message: string, details?: unknown) => void;
  readonly now?: () => number;
  readonly intervalMs?: number;
}

/** Whether a chat events item holds a message a viewer would see. */
export function liveShareActivityIn(item: CoreChatEventsItem): boolean {
  return item.changes.some((change) => {
    if (change.type === 'message.upserted')
      return projectLiveShareMessage(change.message) !== null;
    if (change.type === 'messages.replaced')
      return change.messages.some(
        (message) => projectLiveShareMessage(message) !== null,
      );
    return false;
  });
}

interface Watched {
  readonly entry: LiveShareActivityEntry;
  /** When the watch opened: earlier items are the stream's replay. */
  readonly openedAt: number;
  close: (() => void) | null;
  ended: boolean;
  lastReportAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  /** Activity seen since the last report started. */
  owed: boolean;
}

export class LiveShareOwnerActivity {
  private readonly watched = new Map<string, Watched>();
  /** Per share, the wait before a watch that ended opens again. */
  private readonly reopenDelayMs = new Map<string, number>();
  private readonly reopenTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private stopped = false;

  constructor(private readonly options: LiveShareOwnerActivityOptions) {}

  /** Watches exactly the shares that have someone on them now. */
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

  stop(): void {
    this.stopped = true;
    for (const shareId of Array.from(this.watched.keys())) this.drop(shareId);
    for (const shareId of Array.from(this.reopenTimers.keys()))
      this.cancelReopen(shareId);
  }

  private open(
    entry: LiveShareActivityEntry,
    carried?: Pick<Watched, 'lastReportAt' | 'owed'>,
  ): void {
    const watched: Watched = {
      entry,
      openedAt: this.now(),
      close: null,
      ended: false,
      lastReportAt: carried?.lastReportAt ?? Number.NEGATIVE_INFINITY,
      timer: null,
      inFlight: false,
      owed: false,
    };
    this.watched.set(entry.shareId, watched);
    // A burst the ended watch still owed is reported by this one.
    if (carried?.owed === true) this.noted(watched);
    void this.options
      .watch(
        entry,
        (item) => {
          // The stream works: a later end starts the backoff over.
          this.reopenDelayMs.delete(entry.shareId);
          // Already owed and on its way: nothing to work out.
          if (watched.owed && (watched.timer !== null || watched.inFlight))
            return;
          if (Date.parse(item.occurredAt) < watched.openedAt - REPLAY_SLACK_MS)
            return;
          if (liveShareActivityIn(item)) this.noted(watched);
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

  /**
   * The watch ended on its own or couldn't open: it opens again after a
   * backoff, while the share still has someone on it. Activity while it is
   * down (2 seconds to a minute) is replay to the new watch and goes
   * unreported; the next activity reports, so the gap heals itself.
   */
  private ended(watched: Watched): void {
    const { shareId } = watched.entry;
    if (watched.ended || this.watched.get(shareId) !== watched) return;
    watched.ended = true;
    const carried = { lastReportAt: watched.lastReportAt, owed: watched.owed };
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
    watched.inFlight = true;
    watched.lastReportAt = this.now();
    try {
      // Dropped by the web's own limit: it goes again after the interval.
      if (!(await this.options.touch(watched.entry.shareId)))
        watched.owed = true;
    } catch (error) {
      // Refused or unreachable (a web that predates it, the owner's flag
      // off): this burst goes unreported, and the next activity tries again.
      this.options.log?.('Live share activity not reported', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    } finally {
      watched.inFlight = false;
    }
    if (this.watched.get(watched.entry.shareId) !== watched) return;
    if (watched.owed && !watched.timer) this.schedule(watched, this.interval());
  }
}
