import {
  AsyncPublisher,
  type EncodedMessage,
  type TopicPublishHandle,
  type TransportLogger,
} from '@canopy/pubsub';
import type { WebLogger } from '@/lib/logger';
import { serializeDigestJobEvent, type DigestJobEvent } from './job-event';

export interface DigestJobPublisherConfig {
  enabled: boolean;
  projectId: string;
  topicName: string;
}

export interface DigestJobPubSubClient {
  topic(name: string): TopicPublishHandle;
}

export class DigestJobPublisher extends AsyncPublisher<DigestJobEvent> {
  protected readonly enabled: boolean;
  protected readonly topicName: string;
  protected readonly logger: TransportLogger;
  private client: DigestJobPubSubClient | undefined;

  constructor(
    private readonly config: DigestJobPublisherConfig,
    logger: WebLogger,
    private readonly createClient: (projectId: string) => DigestJobPubSubClient,
  ) {
    super();
    this.enabled = config.enabled;
    this.topicName = config.topicName;
    this.logger = logger;
  }

  protected createTopic(): Promise<TopicPublishHandle> {
    if (!this.config.projectId || !this.topicName) {
      throw new Error(
        'Digest publishing enabled without project/topic configuration',
      );
    }
    this.client ??= this.createClient(this.config.projectId);
    return Promise.resolve(this.client.topic(this.topicName));
  }

  protected encode(event: DigestJobEvent): EncodedMessage {
    return {
      data: Buffer.from(serializeDigestJobEvent(event), 'utf8'),
      attributes: {
        schemaVersion: String(event.schemaVersion),
        digestExternalId: event.digestExternalId,
      },
    };
  }

  protected eventId(event: DigestJobEvent): string {
    return event.digestExternalId;
  }
}

export function readDigestJobPublisherConfig(
  env: Record<string, string | undefined>,
): DigestJobPublisherConfig {
  return {
    enabled: env.DIGEST_PUBLISH_ENABLED === 'true',
    projectId: env.GOOGLE_CLOUD_PROJECT?.trim() ?? '',
    topicName: env.DIGEST_PUBSUB_TOPIC?.trim() ?? '',
  };
}
