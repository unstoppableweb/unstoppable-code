import type { VoiceHandoffStatus } from '@canopy/protocol/remote-control';
import type { HostedSlackTurnStatus } from '@canopy/protocol/remote-control/channels';

type TurnState = HostedSlackTurnStatus['state'];

/** Where a handed-off message lives: its Orchestrator Work Entry and tab. */
export interface HandoffTarget {
  readonly handoffId: string;
  readonly title: string;
  /** Absent when the reader finds the entry from the chat. */
  readonly worktreeId?: string;
  readonly chatId: string;
}

/** Read-only views of the Orchestrator turn the handoff started. */
export interface HandoffReads {
  /** The turn's state; the handoff ID is the message's `userMessageId`. */
  status(target: HandoffTarget): Promise<TurnState>;
  /** The turn's final assistant text, once it completed. */
  reply(target: HandoffTarget): Promise<string | null>;
}

export interface HandoffReporter {
  announce(text: string): void;
  status(target: HandoffTarget, status: VoiceHandoffStatus): void;
  /** A short spoken summary of a finished reply. */
  summarize(text: string): Promise<string>;
}

export interface HandoffTimers {
  setInterval(callback: () => void, ms: number): NodeJS.Timeout;
  clearInterval(handle: NodeJS.Timeout): void;
  now(): number;
}

export const HANDOFF_POLL_MS = 3_000;
/** A send the Orchestrator never shows within this long has failed. */
const NOT_FOUND_GRACE_MS = 30_000;
const MAX_TRACKED = 5;
const MAX_READ_FAILURES = 10;

interface Tracked {
  readonly target: HandoffTarget;
  readonly since: number;
  reported: VoiceHandoffStatus | null;
  failures: number;
  busy: boolean;
}

/**
 * Follows the Orchestrator turns a call handed off, for as long as the call
 * lasts, and speaks what changes: started, waiting on the person, done (with
 * a summary) or failed. Stopping only stops listening; it never touches the
 * task.
 */
export class HandoffTracker {
  private readonly tracked = new Map<string, Tracked>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly reads: HandoffReads,
    private readonly reporter: HandoffReporter,
    private readonly timers: HandoffTimers,
  ) {}

  track(target: HandoffTarget): void {
    if (this.tracked.has(target.handoffId)) return;
    if (this.tracked.size >= MAX_TRACKED) {
      const oldest = this.tracked.keys().next().value;
      if (oldest !== undefined) this.tracked.delete(oldest);
    }
    this.tracked.set(target.handoffId, {
      target,
      since: this.timers.now(),
      reported: 'sent',
      failures: 0,
      busy: false,
    });
    this.reporter.status(target, 'sent');
    this.timer ??= this.timers.setInterval(
      () => void this.poll(),
      HANDOFF_POLL_MS,
    );
    void this.poll();
  }

  stop(): void {
    if (this.timer !== null) this.timers.clearInterval(this.timer);
    this.timer = null;
    this.tracked.clear();
  }

  /** One read of every tracked turn. Exposed for tests. */
  async poll(): Promise<void> {
    await Promise.all(
      [...this.tracked.values()].map((entry) => this.check(entry)),
    );
    if (this.tracked.size === 0 && this.timer !== null) {
      this.timers.clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async check(entry: Tracked): Promise<void> {
    if (entry.busy) return;
    entry.busy = true;
    try {
      const state = await this.reads.status(entry.target);
      entry.failures = 0;
      await this.apply(entry, state);
    } catch {
      entry.failures += 1;
      if (entry.failures >= MAX_READ_FAILURES)
        this.finish(entry, 'failed', null);
    } finally {
      entry.busy = false;
    }
  }

  private async apply(entry: Tracked, state: TurnState): Promise<void> {
    const { title } = entry.target;
    switch (state) {
      case 'queued':
      case 'running':
        if (entry.reported !== 'working') {
          entry.reported = 'working';
          this.reporter.status(entry.target, 'working');
          this.reporter.announce(`The Orchestrator is working on ${title}.`);
        }
        return;
      case 'waiting_on_user':
        if (entry.reported !== 'waiting') {
          entry.reported = 'waiting';
          this.reporter.status(entry.target, 'waiting');
          this.reporter.announce(
            // Phone calls and desktop voice mode both say this: the answer
            // goes in the Orchestrator chat, wherever the person opens it.
            `The Orchestrator needs your answer on ${title}. Answer it in the Orchestrator chat.`,
          );
        }
        return;
      case 'completed': {
        const reply = await this.reads.reply(entry.target).catch(() => null);
        let summary = '';
        if (reply)
          summary = await this.reporter.summarize(reply).catch(() => '');
        this.finish(
          entry,
          'done',
          `${title} is done.${summary ? ` ${summary}` : ''}`,
        );
        return;
      }
      case 'failed':
      case 'cancelled':
        this.finish(entry, 'failed', `${title} didn't finish.`);
        return;
      case 'not_found':
        if (this.timers.now() - entry.since > NOT_FOUND_GRACE_MS)
          this.finish(
            entry,
            'failed',
            `I couldn't find ${title} with the Orchestrator.`,
          );
        return;
    }
  }

  private finish(
    entry: Tracked,
    status: 'done' | 'failed',
    line: string | null,
  ): void {
    if (!this.tracked.delete(entry.target.handoffId)) return;
    this.reporter.status(entry.target, status);
    if (line) this.reporter.announce(line);
  }
}
