import 'server-only';
import type { PublishResult } from '@canopy/pubsub';
import { SLACK_TRACKING_BACKSTOP_MS } from './reply';
import {
  SLACK_REPLY_JOB_SCHEMA_VERSION,
  type SlackReplyJob,
} from './reply-publisher';
import type { SlackTrackingWakeStore } from './reply-store';

export const SLACK_TRACKING_WAKE_INTERVAL_MS = 15_000;
export const SLACK_TRACKING_WAKE_BATCH = 25;

export interface SlackTrackingWakerDeps {
  readonly store: Pick<SlackTrackingWakeStore, 'claimDueWakes' | 'clearWake'>;
  publish(job: SlackReplyJob): Promise<PublishResult>;
  readonly logger: {
    info(message: string, meta?: Record<string, unknown>): void;
    error(message: string, meta?: Record<string, unknown>): void;
  };
  readonly intervalMs?: number;
}

export interface SlackTrackingWaker {
  start(): void;
  stop(): void;
  inFlight(): Promise<void> | undefined;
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
      const { store } = deps;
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
