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

export type PublishAndStampOutcome = ChannelPublishOutcome;

const log = loggerFor('slack/events');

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
