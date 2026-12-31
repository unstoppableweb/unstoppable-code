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

export interface SlackDispatchJob extends SlackEventKey {
  readonly schemaVersion: typeof SLACK_DISPATCH_JOB_SCHEMA_VERSION;
  readonly eventType: string;
}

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
