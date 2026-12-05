// ---------------------------------------------------------------------------
// Publishing a recorded mention's dispatch job and stamping its row
// (CAN-7605), shared by the events endpoint and the sweeper.
//
// The publish races a deadline, because the Pub/Sub client's own timeout does
// not cover client auth or topic setup on a cold pod. A publish that succeeds
// after the deadline still stamps the row, so a slow success is not
// republished; a stamp that fails leaves the row pending, and the sweeper
// republishes it (the worker's claim absorbs the duplicate). The race and the
// stamp are the channel core's (`publishJobAndStamp` in `messaging-channels/core/ingress.ts`).
// ---------------------------------------------------------------------------

import 'server-only';
import type { PublishResult } from '@canopy/pubsub';
import { loggerFor } from '@/lib/logger';
import {
  publishJobAndStamp,
  type ChannelPublishOutcome,
} from '@/lib/messaging-channels/core/ingress';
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
export type PublishAndStampOutcome = ChannelPublishOutcome;

const log = loggerFor('slack/events');

/**
 * Publishes the IDs-only dispatch job and stamps the row, through the
 * channel core's `publishJobAndStamp` (CAN-9003). Never rejects.
 */
export function publishAndStamp(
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
  return publishJobAndStamp({
    key: { teamId: event.teamId, appId: event.appId, eventId: event.eventId },
    publish: () => publish(job),
    markPublished: (key, at) => store.markPublished(key, at),
    deadlineMs,
    now,
    onStampFailed: (error) => {
      log.warn('Slack event publish stamp failed', {
        teamId: event.teamId,
        appId: event.appId,
        eventId: event.eventId,
        ...errorLogFields(error),
      });
    },
  });
}
