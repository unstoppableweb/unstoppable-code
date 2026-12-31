import type {
  ResumeQueueEntry,
  ResumeQueueSnapshot,
} from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isChatStateConstructionAdmitted } from './chat-state-construction-gate';
import {
  isTransientResumeQueueError,
  type ResumeQueueEntryRetryError,
} from './resume-queue-service';

export const RESUME_CHECKS = {
  limitMs: 15_000,
  retryMs: 30_000,
  maxFailures: 120,
};
const QUIET_MS = 250;

const UNCHECKED =
  'This resume could not be checked yet. It will be tried again.';
const GIVEN_UP =
  'The background service could not check this chat for about an hour, so it was not resumed. It remains available in interrupted sessions.';

interface Wait {
  readonly reason: string;
  readonly failures: number;
  readonly retryAt: number;
  readonly read?: number;
}

function withinLimit<T>(check: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new CheckTimedOutError('The check gave no answer.')),
      RESUME_CHECKS.limitMs,
    );
  });
  return Promise.race([check, limit]).finally(() => clearTimeout(timer));
}

class CheckTimedOutError extends Error {}

export class ResumeQueueChecks {
  private readonly waits = new Map<string, Wait>();
  private readonly givenUp = new Set<string>();
  private readonly sendFailures = new Map<string, number>();
  private quietUntil = 0;

  async ready(
    entry: ResumeQueueEntry,
    canDispatch: () => Promise<boolean | string>,
  ): Promise<boolean | string> {
    if (isChatStateConstructionAdmitted()) return canDispatch();
    this.givenUp.delete(entry.id);
    const wait = this.waits.get(entry.id);
    if (
      this.quietUntil > Date.now() ||
      (wait !== undefined && wait.retryAt > Date.now())
    )
      return false;
    let ready: boolean | string;
    try {
      ready = await withinLimit(canDispatch());
    } catch (error) {
      if (error instanceof CheckTimedOutError)
        this.quietUntil = Date.now() + QUIET_MS;
      if (!wait?.failures)
        logMainProcessWarn(
          '[resume-queue] A queued resume waits: its check failed',
          error,
        );
      return this.failed(entry.id, {
        reason: UNCHECKED,
        failures:
          (wait?.failures ?? 0) + (isTransientResumeQueueError(error) ? 0 : 1),
        retryAt: Date.now() + RESUME_CHECKS.retryMs,
      });
    }
    if (typeof ready === 'string') {
      const { RESUME_UNCHECKED, RESUME_UNREAD } =
        await import('../lib/resume-chat-reads');
      if (ready === RESUME_UNREAD) {
        this.waits.set(entry.id, {
          failures: 0,
          ...wait,
          reason: ready,
          retryAt: 0,
        });
        return false;
      }
      this.waits.delete(entry.id);
      return entry.error === RESUME_UNCHECKED ? false : ready;
    }
    if (!ready && entry.target.kind === 'chat') {
      const { failedResumeRead } = await import('../lib/resume-chat-reads');
      const read = failedResumeRead(entry.target);
      if (read)
        return this.failed(entry.id, {
          reason: read.waitsFor,
          failures:
            (wait?.failures ?? 0) +
            (read.away || read.attempt === wait?.read ? 0 : 1),
          retryAt: 0,
          read: read.attempt,
        });
    }
    this.waits.delete(entry.id);
    return ready;
  }

  private failed(id: string, wait: Wait): boolean {
    if (
      wait.failures + (this.sendFailures.get(id) ?? 0) <
      RESUME_CHECKS.maxFailures
    ) {
      this.waits.set(id, wait);
      return false;
    }
    this.waits.set(id, { ...wait, failures: wait.failures - 1, retryAt: 0 });
    this.givenUp.add(id);
    return true;
  }

  retryLater(id: string, refusal: ResumeQueueEntryRetryError): void {
    const failures =
      (this.sendFailures.get(id) ?? 0) + (refusal.counts ? 1 : 0);
    if (failures >= RESUME_CHECKS.maxFailures) {
      this.sendFailures.delete(id);
      this.waits.delete(id);
      throw new Error(GIVEN_UP);
    }
    this.sendFailures.set(id, failures);
    this.waits.set(id, {
      reason: refusal.message,
      failures: 0,
      retryAt: Date.now() + RESUME_CHECKS.retryMs,
    });
  }

  refusal(id: string): string | undefined {
    if (!this.givenUp.delete(id)) return undefined;
    this.waits.delete(id);
    this.sendFailures.delete(id);
    return GIVEN_UP;
  }

  shown(snapshot: ResumeQueueSnapshot): ResumeQueueSnapshot {
    if (this.waits.size === 0) return snapshot;
    return {
      ...snapshot,
      entries: snapshot.entries.map((entry) => {
        const reason = this.waits.get(entry.id)?.reason;
        return reason !== undefined &&
          entry.status === 'waiting' &&
          entry.error === undefined
          ? { ...entry, error: reason }
          : entry;
      }),
    };
  }

  shownKey(snapshot: ResumeQueueSnapshot): string {
    const live = new Set(snapshot.entries.map(({ id }) => id));
    for (const id of [...this.waits.keys()])
      if (!live.has(id)) this.waits.delete(id);
    for (const id of [...this.sendFailures.keys()])
      if (!live.has(id)) this.sendFailures.delete(id);
    return this.waits.size === 0
      ? ''
      : JSON.stringify([
          snapshot.revision,
          [...this.waits].map(([id, { reason }]) => [id, reason]),
        ]);
  }
}
