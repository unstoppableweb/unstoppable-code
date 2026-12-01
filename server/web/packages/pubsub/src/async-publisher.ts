import {
  redactError,
  type PublishResult,
  type TransportLogger,
} from './message-context';

/** The serialized, ready-to-publish message: an encoded body and attributes. */
export interface EncodedMessage {
  /** Avro-JSON-encoded event body. */
  data: Buffer;
  /** String-valued Pub/Sub attributes (validated by the subscriber). */
  attributes: Record<string, string>;
}

/**
 * Minimal structural view of a Pub/Sub topic publish handle. The concrete
 * `@google-cloud/pubsub` topic is created by the app's composition root and
 * adapted to this port; the base never imports the Pub/Sub SDK directly.
 */
export interface TopicPublishHandle {
  /** Publish a single message; resolves with the Pub/Sub message ID. */
  publishMessage(message: EncodedMessage): Promise<string>;
}

/** Public contract implemented by {@link AsyncPublisher} and its derivations. */
export interface EventPublisher<TEvent> {
  publish(event: TEvent): Promise<PublishResult>;
}

/**
 * Reusable base for any versioned async event publisher.
 *
 * Owns the cross-cutting concerns: the cached topic handle, the enabled gate,
 * Avro-JSON encoding (via the {@link encode} seam), and error swallowing with
 * redacted logging. Derivations (e.g. the email `EmailPublisher`, backend) supply
 * only the contract type and the topic/codec/logging seams.
 */
export abstract class AsyncPublisher<TEvent> implements EventPublisher<TEvent> {
  /** Topic the derivation publishes to. */
  protected abstract readonly topicName: string;
  /** Enabled/disabled gate; when false, `publish` logs metadata only. */
  protected abstract readonly enabled: boolean;
  /** Redacted structured logger. */
  protected abstract readonly logger: TransportLogger;

  private cachedTopicPromise: Promise<TopicPublishHandle> | undefined;

  /** Create the Pub/Sub topic handle. Invoked at most once, then cached. */
  protected abstract createTopic(): Promise<TopicPublishHandle>;
  /** Validate + Avro-JSON-encode the event into a publishable message. */
  protected abstract encode(event: TEvent): EncodedMessage;
  /** Stable event ID used for logging and the {@link PublishResult}. */
  protected abstract eventId(event: TEvent): string;

  /**
   * Publish an event. Never throws: when disabled it logs metadata and returns
   * a `disabled` result; on a transport error it logs (redacted) and returns a
   * `failed` result so the caller's transaction is never broken.
   */
  async publish(event: TEvent): Promise<PublishResult> {
    const eventId = this.eventId(event);

    if (!this.enabled) {
      this.logger.info('async publish skipped (publishing disabled)', {
        topic: this.topicName,
        eventId,
      });
      return { status: 'disabled', eventId };
    }

    try {
      const message = this.encode(event);
      const topic = await this.resolveTopic();
      const messageId = await topic.publishMessage(message);
      this.logger.info('async event published', {
        topic: this.topicName,
        eventId,
        messageId,
      });
      return { status: 'published', eventId, messageId };
    } catch (error) {
      this.logger.error('async event publish failed', {
        topic: this.topicName,
        eventId,
        error: redactError(error),
      });
      return { status: 'failed', eventId };
    }
  }

  private async resolveTopic(): Promise<TopicPublishHandle> {
    if (this.cachedTopicPromise === undefined) {
      const creation = this.createTopic();
      this.cachedTopicPromise = creation;
      try {
        return await creation;
      } catch (error) {
        if (this.cachedTopicPromise === creation) {
          this.cachedTopicPromise = undefined;
        }
        throw error;
      }
    }
    return this.cachedTopicPromise;
  }
}
