// ---------------------------------------------------------------------------
// The Slack dispatch job (CAN-7605): an IDs-only Pub/Sub message announcing a
// recorded mention, or a thread follow-up (CAN-7832), to the dispatch worker
// (CAN-7607), which reads the row by the triple. The `eventType` attribute is
// informational: the worker trusts the row's own type. No message text
// travels through Pub/Sub, so none sits in its retention or dead-letter
// topics. `publish` never throws (`AsyncPublisher`).
// ---------------------------------------------------------------------------

import 'server-only';
import {
  AsyncPublisher,
  type EncodedMessage,
  type TopicPublishHandle,
  type TransportLogger,
} from '@canopy/pubsub';
import { z } from 'zod';
import type { WebLogger } from '@/lib/logger';
import type { SlackEventKey } from './event-store';

export const SLACK_DISPATCH_JOB_SCHEMA_VERSION = 1;

/** The job body: `{ schemaVersion, teamId, appId, eventId }`. */
export interface SlackDispatchJob extends SlackEventKey {
  readonly schemaVersion: typeof SLACK_DISPATCH_JOB_SCHEMA_VERSION;
  /** A message attribute only; not part of the body. */
  readonly eventType: string;
}

/**
 * The publish ceiling for one job. The endpoint answers Slack within 3
 * seconds, so a publish gets half of that; the row stays pending for the
 * sweeper when it runs out.
 */
export const SLACK_DISPATCH_PUBLISH_TIMEOUT_MS = 1_500;

export interface SlackDispatchTopicPublishOptions {
  gaxOpts: { retry: null; timeout: number };
}

const PUBLISH_OPTIONS: SlackDispatchTopicPublishOptions = {
  gaxOpts: { retry: null, timeout: SLACK_DISPATCH_PUBLISH_TIMEOUT_MS },
};

export interface SlackDispatchPublisherConfig {
  enabled: boolean;
  projectId: string;
  topicName: string;
}

export interface SlackDispatchPubSubClient {
  topic(
    name: string,
    options: SlackDispatchTopicPublishOptions,
  ): TopicPublishHandle;
}

/** The job body as JSON. */
export function serializeSlackDispatchJob(job: SlackDispatchJob): string {
  return JSON.stringify({
    schemaVersion: job.schemaVersion,
    teamId: job.teamId,
    appId: job.appId,
    eventId: job.eventId,
  });
}

export class SlackDispatchPublisher extends AsyncPublisher<SlackDispatchJob> {
  protected readonly enabled: boolean;
  protected readonly topicName: string;
  protected readonly logger: TransportLogger;
  private client: SlackDispatchPubSubClient | undefined;

  constructor(
    private readonly config: SlackDispatchPublisherConfig,
    logger: WebLogger,
    private readonly createClient: (
      projectId: string,
    ) => SlackDispatchPubSubClient,
  ) {
    super();
    this.enabled = config.enabled;
    this.topicName = config.topicName;
    this.logger = logger;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  protected createTopic(): Promise<TopicPublishHandle> {
    if (!this.config.projectId || !this.topicName) {
      throw new Error(
        'Slack dispatch publishing enabled without project/topic configuration',
      );
    }
    this.client ??= this.createClient(this.config.projectId);
    return Promise.resolve(this.client.topic(this.topicName, PUBLISH_OPTIONS));
  }

  protected encode(job: SlackDispatchJob): EncodedMessage {
    return {
      data: Buffer.from(serializeSlackDispatchJob(job), 'utf8'),
      attributes: {
        schemaVersion: String(job.schemaVersion),
        eventType: job.eventType,
      },
    };
  }

  protected eventId(job: SlackDispatchJob): string {
    return [job.teamId, job.appId, job.eventId].join('/');
  }
}

/**
 * Publishing is on only when both the project and the topic are set; an
 * absent topic yields `disabled`. There is no separate switch.
 */
export function readSlackDispatchPublisherConfig(
  env: Record<string, string | undefined>,
): SlackDispatchPublisherConfig {
  const projectId = env.GOOGLE_CLOUD_PROJECT?.trim() ?? '';
  const topicName = env.SLACK_DISPATCH_PUBSUB_TOPIC?.trim() ?? '';
  return {
    enabled: projectId.length > 0 && topicName.length > 0,
    projectId,
    topicName,
  };
}

const SlackDispatchJobBodySchema = z.object({
  schemaVersion: z.literal(SLACK_DISPATCH_JOB_SCHEMA_VERSION),
  teamId: z.string().min(1).max(32),
  appId: z.string().min(1).max(32),
  eventId: z.string().min(1).max(32),
});

/**
 * Reads a dispatch job's body (CAN-7607), or `null` when it is malformed.
 * The event type travels as an attribute; the worker handles `app_mention`.
 */
export function parseSlackDispatchJob(
  data: string,
  attributes: Readonly<Record<string, string>> = {},
): SlackDispatchJob | null {
  let body: unknown;
  try {
    body = JSON.parse(data);
  } catch {
    return null;
  }
  const parsed = SlackDispatchJobBodySchema.safeParse(body);
  if (!parsed.success) return null;
  return { ...parsed.data, eventType: attributes.eventType ?? 'app_mention' };
}
