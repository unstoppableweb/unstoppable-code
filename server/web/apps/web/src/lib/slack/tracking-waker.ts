// ---------------------------------------------------------------------------
// The Slack work-tracking waker (slack work tracking). A tracked reply row
// parks between updates: its job is acked and nothing redelivers it. Every
// 15 seconds the waker stamps up to 25 due rows on the database clock and
// publishes a reply job for each:
//
// - a wake was requested since the last wake (the desktop's push through
//   `POST /api/v1/slack/thread-updates`, a ✋ stop, or a newer tracked row in
//   the tab); or
// - nothing happened for `SLACK_TRACKING_BACKSTOP_MS` (a lost push, the
//   72-hour limit).
//
// It runs in the Slack worker, the only deployment that can publish to the
// reply topic; web pods only write the request column. A failed publish
// clears its stamp so the next tick retries; a crash between the stamp and
// the publish is covered by the backstop. A duplicate job is harmless: the
// claim lease makes the second copy nack, and it reruns after the first.
//
// Never-exit rule: every tick catches and logs. Logs carry counts only.
// ---------------------------------------------------------------------------

import 'server-only';
import type { PublishResult } from '@canopy/pubsub';
import { SLACK_TRACKING_BACKSTOP_MS } from './reply';
import {
  SLACK_REPLY_JOB_SCHEMA_VERSION,
  type SlackReplyJob,
} from './reply-publisher';
import type { SlackTrackingWakeStore } from './reply-store';

/** How often the waker looks for due rows. */
export const SLACK_TRACKING_WAKE_INTERVAL_MS = 15_000;
/** Rows one tick wakes at most. */
export const SLACK_TRACKING_WAKE_BATCH = 25;

export interface SlackTrackingWakerDeps {
  /**
   * The store for one tick: a tick claims rows and clears some by id, so it
   * uses one table set throughout (CAN-9008).
   */
  readonly store: () => Promise<
    Pick<SlackTrackingWakeStore, 'claimDueWakes' | 'clearWake'>
  >;
  publish(job: SlackReplyJob): Promise<PublishResult>;
  readonly logger: {
    info(message: string, meta?: Record<string, unknown>): void;
    error(message: string, meta?: Record<string, unknown>): void;
  };
  readonly intervalMs?: number;
}

export interface SlackTrackingWaker {
  start(): void;
  /** Stops the timer; a tick in flight finishes (see `inFlight`). */
  stop(): void;
  /** The tick in flight, for the shutdown drain. */
  inFlight(): Promise<void> | undefined;
  /** One tick, for tests and the first run. */
  tick(): Promise<void>;
}

export function createSlackTrackingWaker(
  deps: SlackTrackingWakerDeps,
): SlackTrackingWaker {
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;

  const runTick = async (): Promise<void> => {
    let woken = 0;
    let failed = 0;
    let clearFailed = 0;
    try {
      const store = await deps.store();
      const due = await store.claimDueWakes(
        SLACK_TRACKING_WAKE_BATCH,
        SLACK_TRACKING_BACKSTOP_MS,
      );
      for (const wake of due) {
        let published = false;
        try {
          const result = await deps.publish({
            schemaVersion: SLACK_REPLY_JOB_SCHEMA_VERSION,
            teamId: wake.teamId,
            appId: wake.appId,
            eventId: wake.eventId,
          });
          published = result.status === 'published';
        } catch {
          published = false;
        }
        if (published) {
          woken += 1;
          continue;
        }
        failed += 1;
        try {
          await store.clearWake(wake.id, wake.stamp);
        } catch {
          // The backstop retries it; counted so a stuck row can be traced.
          clearFailed += 1;
        }
      }
      if (woken > 0 || failed > 0) {
        deps.logger.info('slack_worker.tracking_woken', {
          woken,
          failed,
          clearFailed,
        });
      }
    } catch (error) {
      deps.logger.error('slack_worker.tracking_wake_failed', {
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
  };

  const tick = (): Promise<void> => {
    if (running) return running;
    running = runTick().finally(() => {
      running = undefined;
    });
    return running;
  };

  return {
    start: () => {
      if (stopped || timer) return;
      timer = setInterval(() => {
        if (!stopped) void tick();
      }, deps.intervalMs ?? SLACK_TRACKING_WAKE_INTERVAL_MS);
      void tick();
    },
    stop: () => {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    inFlight: () => running,
    tick,
  };
}
