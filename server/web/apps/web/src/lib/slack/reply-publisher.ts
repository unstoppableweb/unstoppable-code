// ---------------------------------------------------------------------------
// The Slack reply job (CAN-7607 → CAN-7608): an IDs-only Pub/Sub message the
// dispatch worker publishes after a mention's mapping row commits, telling
// the reply worker to wait for the turn and answer in the thread. The reply
// worker reads `slack_mention_dispatches` by the triple. No text or user IDs
// travel through Pub/Sub. The same job can arrive more than once (a dispatch
// retry republishes it), so the reply worker dedupes on the triple.
// `publish` never throws (`AsyncPublisher`).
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

export const SLACK_REPLY_JOB_SCHEMA_VERSION = 1;

/** The job body: `{ schemaVersion, teamId, appId, eventId }`. */
export interface SlackReplyJob extends SlackEventKey {
  readonly schemaVersion: typeof SLACK_REPLY_JOB_SCHEMA_VERSION;
}

/** The worker isn't answering Slack; a publish may take a few seconds. */
export const SLACK_REPLY_PUBLISH_TIMEOUT_MS = 5_000;

export interface SlackReplyTopicPublishOptions {
  gaxOpts: { retry: null; timeout: number };
}

const PUBLISH_OPTIONS: SlackReplyTopicPublishOptions = {
  gaxOpts: { retry: null, timeout: SLACK_REPLY_PUBLISH_TIMEOUT_MS },
};

export interface SlackReplyPublisherConfig {
  enabled: boolean;
  projectId: string;
  topicName: string;
}

export interface SlackReplyPubSubClient {
  topic(
    name: string,
    options: SlackReplyTopicPublishOptions,
  ): TopicPublishHandle;
}

/** The job body as JSON. */
export function serializeSlackReplyJob(job: SlackReplyJob): string {
  return JSON.stringify({
    schemaVersion: job.schemaVersion,
    teamId: job.teamId,
    appId: job.appId,
    eventId: job.eventId,
  });
}

const SlackReplyJobSchema = z.object({
  schemaVersion: z.literal(SLACK_REPLY_JOB_SCHEMA_VERSION),
  teamId: z.string().min(1).max(32),
  appId: z.string().min(1).max(32),
  eventId: z.string().min(1).max(32),
});

/** Reads a reply job's body, or `null` when it is malformed. */
export function parseSlackReplyJob(data: string): SlackReplyJob | null {
  let body: unknown;
  try {
    body = JSON.parse(data);
  } catch {
    return null;
  }
  const parsed = SlackReplyJobSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

export class SlackReplyPublisher extends AsyncPublisher<SlackReplyJob> {
  protected readonly enabled: boolean;
  protected readonly topicName: string;
  protected readonly logger: TransportLogger;
  private client: SlackReplyPubSubClient | undefined;

  constructor(
    private readonly config: SlackReplyPublisherConfig,
    logger: WebLogger,
    private readonly createClient: (
      projectId: string,
    ) => SlackReplyPubSubClient,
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
        'Slack reply publishing enabled without project/topic configuration',
      );
    }
    this.client ??= this.createClient(this.config.projectId);
    return Promise.resolve(this.client.topic(this.topicName, PUBLISH_OPTIONS));
  }

  protected encode(job: SlackReplyJob): EncodedMessage {
    return {
      data: Buffer.from(serializeSlackReplyJob(job), 'utf8'),
      attributes: { schemaVersion: String(job.schemaVersion) },
    };
  }

  protected eventId(job: SlackReplyJob): string {
    return [job.teamId, job.appId, job.eventId].join('/');
  }
}

/** Publishing is on only when both the project and the topic are set. */
export function readSlackReplyPublisherConfig(
  env: Record<string, string | undefined>,
): SlackReplyPublisherConfig {
  const projectId = env.GOOGLE_CLOUD_PROJECT?.trim() ?? '';
  const topicName = env.SLACK_REPLY_PUBSUB_TOPIC?.trim() ?? '';
  return {
    enabled: projectId.length > 0 && topicName.length > 0,
    projectId,
    topicName,
  };
}
