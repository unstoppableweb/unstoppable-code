// ---------------------------------------------------------------------------
// The IDs-only Pub/Sub jobs for channels on the channel-neutral tables
// (CAN-9005, the first such channel): one dispatch topic and one reply topic
// shared by every channel, each job naming its row by `(channel, realm,
// eventKey)`. No message text travels through Pub/Sub, so none sits in its
// retention or dead-letter topics. Publishing is on only where the project
// and the topic are set; `publish` never throws (`AsyncPublisher`).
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
import type { ChannelId } from '../core/contract';
import { isChannelIdentifier, type ChannelEventKey } from '../core/ids';
import {
  CHANNEL_DISPATCH_JOB_SCHEMA_VERSION,
  CHANNEL_INGRESS_PUBLISH_TIMEOUT_MS,
  type ChannelDispatchJobBody,
  type ChannelReplyJobBody,
} from '../core/ingress';

type Env = Record<string, string | undefined>;

/** The channels whose jobs these topics carry. */
const TABLE_CHANNELS: readonly ChannelId[] = ['telegram', 'webhook'];

function channelOf(value: string): ChannelId | null {
  return TABLE_CHANNELS.find((channel) => channel === value) ?? null;
}

const KeySchema = z.object({
  schemaVersion: z.literal(CHANNEL_DISPATCH_JOB_SCHEMA_VERSION),
  channel: z.string(),
  realm: z.string().refine(isChannelIdentifier),
  eventKey: z.string().refine(isChannelIdentifier),
});

function parseKey(data: string): ChannelEventKey | null {
  let body: unknown;
  try {
    body = JSON.parse(data);
  } catch {
    return null;
  }
  const parsed = KeySchema.safeParse(body);
  if (!parsed.success) return null;
  const channel = channelOf(parsed.data.channel);
  if (channel === null) return null;
  return { channel, realm: parsed.data.realm, eventKey: parsed.data.eventKey };
}

/** A dispatch job's body, or null when it is malformed. */
export function parseChannelDispatchJob(
  data: string,
  attributes: Readonly<Record<string, string>> = {},
): ChannelDispatchJobBody | null {
  const key = parseKey(data);
  if (key === null) return null;
  return {
    schemaVersion: CHANNEL_DISPATCH_JOB_SCHEMA_VERSION,
    ...key,
    // Informational: the worker trusts the row's own type.
    eventType: attributes.eventType ?? 'mention',
  };
}

/** A reply job's body, or null when it is malformed. */
export function parseChannelReplyJob(data: string): ChannelReplyJobBody | null {
  const key = parseKey(data);
  if (key === null) return null;
  return { schemaVersion: CHANNEL_DISPATCH_JOB_SCHEMA_VERSION, ...key };
}

function serializeKey(job: ChannelEventKey): string {
  return JSON.stringify({
    schemaVersion: CHANNEL_DISPATCH_JOB_SCHEMA_VERSION,
    channel: job.channel,
    realm: job.realm,
    eventKey: job.eventKey,
  });
}

interface TopicClient {
  topic(name: string, options: PublishOptions): TopicPublishHandle;
}

class ChannelJobPublisher<
  J extends ChannelEventKey & { readonly eventType?: string },
> extends AsyncPublisher<J> {
  protected readonly enabled: boolean;
  protected readonly topicName: string;
  protected readonly logger: TransportLogger;
  private client: TopicClient | undefined;

  constructor(
    private readonly projectId: string,
    topicName: string,
    logger: TransportLogger,
  ) {
    super();
    this.enabled = projectId !== '' && topicName !== '';
    this.topicName = topicName;
    this.logger = logger;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  protected createTopic(): Promise<TopicPublishHandle> {
    this.client ??= new PubSub({ projectId: this.projectId });
    return Promise.resolve(
      this.client.topic(this.topicName, {
        gaxOpts: { retry: null, timeout: CHANNEL_INGRESS_PUBLISH_TIMEOUT_MS },
      }),
    );
  }

  protected encode(job: J): EncodedMessage {
    return {
      data: Buffer.from(serializeKey(job), 'utf8'),
      attributes: {
        schemaVersion: String(CHANNEL_DISPATCH_JOB_SCHEMA_VERSION),
        channel: job.channel,
        ...(job.eventType === undefined ? {} : { eventType: job.eventType }),
      },
    };
  }

  protected eventId(job: J): string {
    return [job.channel, job.realm, job.eventKey].join('/');
  }
}

function read(value: string | undefined): string {
  return value?.trim() ?? '';
}

let dispatchPublisher: ChannelJobPublisher<ChannelDispatchJobBody> | undefined;
let replyPublisher: ChannelJobPublisher<ChannelReplyJobBody> | undefined;

function dispatch(env: Env): ChannelJobPublisher<ChannelDispatchJobBody> {
  dispatchPublisher ??= new ChannelJobPublisher(
    read(env.GOOGLE_CLOUD_PROJECT),
    read(env.MESSAGING_CHANNEL_DISPATCH_PUBSUB_TOPIC),
    loggerFor('messaging-channels/dispatch-publisher'),
  );
  return dispatchPublisher;
}

function reply(env: Env): ChannelJobPublisher<ChannelReplyJobBody> {
  replyPublisher ??= new ChannelJobPublisher(
    read(env.GOOGLE_CLOUD_PROJECT),
    read(env.MESSAGING_CHANNEL_REPLY_PUBSUB_TOPIC),
    loggerFor('messaging-channels/reply-publisher'),
  );
  return replyPublisher;
}

export function publishChannelDispatchJob(
  job: ChannelDispatchJobBody,
): Promise<PublishResult> {
  return dispatch(process.env).publish(job);
}

export function publishChannelReplyJob(
  job: ChannelReplyJobBody,
): Promise<PublishResult> {
  return reply(process.env).publish(job);
}

/** Whether a dispatch publish would reach Pub/Sub; the sweeper skips otherwise. */
export function isChannelDispatchPublishingEnabled(): boolean {
  return dispatch(process.env).isEnabled;
}
