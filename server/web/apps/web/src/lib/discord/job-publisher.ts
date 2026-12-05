// ---------------------------------------------------------------------------
// Discord's dispatch and reply jobs (CAN-9007): IDs-only Pub/Sub messages
// naming a `channel_events` row by `(channel, realm, event_key)`, as the
// channel core defines them. No message text travels through Pub/Sub.
// Publishing is on only when both the project and the role's topic are set;
// `publish` never throws (`AsyncPublisher`).
// ---------------------------------------------------------------------------

import 'server-only';
import { PubSub, type PublishOptions } from '@google-cloud/pubsub';
import {
  AsyncPublisher,
  type EncodedMessage,
  type PublishResult,
  type TopicPublishHandle,
  type TransportLogger,
} from '@canopy/pubsub';
import { z } from 'zod';
import { loggerFor } from '@/lib/logger';
import {
  CHANNEL_DISPATCH_JOB_SCHEMA_VERSION,
  CHANNEL_INGRESS_PUBLISH_TIMEOUT_MS,
  type ChannelDispatchJobBody,
  type ChannelReplyJobBody,
} from '@/lib/messaging-channels/core/ingress';

type Env = Record<string, string | undefined>;

export type DiscordJobRole = 'dispatch' | 'reply';

interface PublisherConfig {
  readonly enabled: boolean;
  readonly projectId: string;
  readonly topicName: string;
}

export function readDiscordJobPublisherConfig(
  role: DiscordJobRole,
  env: Env = process.env,
): PublisherConfig {
  const projectId = env.GOOGLE_CLOUD_PROJECT?.trim() ?? '';
  const topicName =
    (role === 'dispatch'
      ? env.DISCORD_DISPATCH_PUBSUB_TOPIC
      : env.DISCORD_REPLY_PUBSUB_TOPIC
    )?.trim() ?? '';
  return {
    enabled: projectId.length > 0 && topicName.length > 0,
    projectId,
    topicName,
  };
}

type DiscordJob = ChannelDispatchJobBody | ChannelReplyJobBody;

function serialize(job: DiscordJob): string {
  return JSON.stringify({
    schemaVersion: job.schemaVersion,
    channel: job.channel,
    realm: job.realm,
    eventKey: job.eventKey,
  });
}

class DiscordJobPublisher extends AsyncPublisher<DiscordJob> {
  protected readonly enabled: boolean;
  protected readonly topicName: string;
  protected readonly logger: TransportLogger;
  private client: PubSub | undefined;

  constructor(private readonly config: PublisherConfig) {
    super();
    this.enabled = config.enabled;
    this.topicName = config.topicName;
    this.logger = loggerFor('discord/job-publisher');
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  protected createTopic(): Promise<TopicPublishHandle> {
    if (!this.config.projectId || !this.topicName) {
      throw new Error(
        'Discord job publishing enabled without project/topic configuration',
      );
    }
    this.client ??= new PubSub({ projectId: this.config.projectId });
    const options: PublishOptions = {
      gaxOpts: { retry: null, timeout: CHANNEL_INGRESS_PUBLISH_TIMEOUT_MS },
    };
    return Promise.resolve(this.client.topic(this.topicName, options));
  }

  protected encode(job: DiscordJob): EncodedMessage {
    return {
      data: Buffer.from(serialize(job), 'utf8'),
      attributes: {
        schemaVersion: String(job.schemaVersion),
        ...('eventType' in job ? { eventType: job.eventType } : {}),
      },
    };
  }

  protected eventId(job: DiscordJob): string {
    return [job.channel, job.realm, job.eventKey].join('/');
  }
}

const publishers = new Map<DiscordJobRole, DiscordJobPublisher>();

function publisherFor(role: DiscordJobRole): DiscordJobPublisher {
  let publisher = publishers.get(role);
  if (publisher === undefined) {
    publisher = new DiscordJobPublisher(readDiscordJobPublisherConfig(role));
    publishers.set(role, publisher);
  }
  return publisher;
}

export function publishDiscordDispatchJob(
  job: ChannelDispatchJobBody,
): Promise<PublishResult> {
  return publisherFor('dispatch').publish(job);
}

export function publishDiscordReplyJob(
  job: ChannelReplyJobBody,
): Promise<PublishResult> {
  return publisherFor('reply').publish(job);
}

/** Whether a role's publishes reach Pub/Sub; the sweeper skips when not. */
export function isDiscordPublishingEnabled(role: DiscordJobRole): boolean {
  return publisherFor(role).isEnabled;
}

const JobBodySchema = z.object({
  schemaVersion: z.literal(CHANNEL_DISPATCH_JOB_SCHEMA_VERSION),
  channel: z.literal('discord'),
  realm: z.string().min(1).max(128),
  eventKey: z.string().min(1).max(128),
});

/** A dispatch job's body, or null when malformed. */
export function parseDiscordDispatchJob(
  data: string,
  attributes: Readonly<Record<string, string>> = {},
): ChannelDispatchJobBody | null {
  const body = parseBody(data);
  if (body === null) return null;
  return { ...body, eventType: attributes.eventType ?? 'mention' };
}

/** A reply job's body, or null when malformed. */
export function parseDiscordReplyJob(data: string): ChannelReplyJobBody | null {
  return parseBody(data);
}

function parseBody(data: string): ChannelReplyJobBody | null {
  let body: unknown;
  try {
    body = JSON.parse(data);
  } catch {
    return null;
  }
  const parsed = JobBodySchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}
