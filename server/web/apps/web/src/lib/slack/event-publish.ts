// ---------------------------------------------------------------------------
// Publishing a recorded mention's dispatch job and stamping its row
// (CAN-7605), shared by the events endpoint and the sweeper.
//
// The publish races a deadline, because the Pub/Sub client's own timeout does
// not cover client auth or topic setup on a cold pod. A publish that succeeds
// after the deadline still stamps the row, so a slow success is not
// republished; a stamp that fails leaves the row pending, and the sweeper
// republishes it (the worker's claim absorbs the duplicate).
// ---------------------------------------------------------------------------

import 'server-only';
import type { PublishResult } from '@canopy/pubsub';
import { loggerFor } from '@/lib/logger';
import {
  SLACK_DISPATCH_JOB_SCHEMA_VERSION,
  type SlackDispatchJob,
} from './dispatch-publisher';
import type { ClaimedSlackEvent, SlackEventStore } from './event-store';
import { errorLogFields } from './response';

export type PublishSlackDispatchJob = (
  job: SlackDispatchJob,
) => Promise<PublishResult>;

/**
 * - `published`: the job was published and the row stamped.
 * - `deferred`: publishing is disabled, failed or passed the deadline; the
 *   row stays pending (a late success still stamps it).
 * - `stamp_failed`: the job was published but the stamp failed; the row
 *   stays pending and will be republished.
 */
export type PublishAndStampOutcome = 'published' | 'deferred' | 'stamp_failed';

const log = loggerFor('slack/events');

const TIMED_OUT = Symbol('timed-out');

async function stamp(
  store: SlackEventStore,
  event: ClaimedSlackEvent,
  now: () => Date,
): Promise<boolean> {
  try {
    await store.markPublished(
      { teamId: event.teamId, appId: event.appId, eventId: event.eventId },
      now(),
    );
    return true;
  } catch (error) {
    log.warn('Slack event publish stamp failed', {
      teamId: event.teamId,
      appId: event.appId,
      eventId: event.eventId,
      ...errorLogFields(error),
    });
    return false;
  }
}

export async function publishAndStamp(
  store: SlackEventStore,
  publish: PublishSlackDispatchJob,
  event: ClaimedSlackEvent,
  deadlineMs: number,
  now: () => Date = () => new Date(),
): Promise<PublishAndStampOutcome> {
  const job: SlackDispatchJob = {
    schemaVersion: SLACK_DISPATCH_JOB_SCHEMA_VERSION,
    teamId: event.teamId,
    appId: event.appId,
    eventId: event.eventId,
    eventType: event.eventType,
  };
  const publishing: Promise<PublishResult['status']> = publish(job).then(
    (result) => result.status,
    () => 'failed' as const,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), deadlineMs);
  });
  const first = await Promise.race([publishing, deadline]);
  clearTimeout(timer);
  if (first === TIMED_OUT) {
    // A late success still stamps; `stamp` never rejects.
    void publishing.then((status) =>
      status === 'published' ? stamp(store, event, now) : undefined,
    );
    return 'deferred';
  }
  if (first !== 'published') return 'deferred';
  return (await stamp(store, event, now)) ? 'published' : 'stamp_failed';
}
