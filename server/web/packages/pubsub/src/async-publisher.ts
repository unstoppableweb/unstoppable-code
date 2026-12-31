import {
  redactError,
  type PublishResult,
  type TransportLogger,
} from './message-context';

export interface EncodedMessage {
  data: Buffer;
  attributes: Record<string, string>;
}

export interface TopicPublishHandle {
  publishMessage(message: EncodedMessage): Promise<string>;
}

export interface EventPublisher<TEvent> {
  publish(event: TEvent): Promise<PublishResult>;
}

export abstract class AsyncPublisher<TEvent> implements EventPublisher<TEvent> {
  protected abstract readonly topicName: string;
  protected abstract readonly enabled: boolean;
  protected abstract readonly logger: TransportLogger;

  private cachedTopicPromise: Promise<TopicPublishHandle> | undefined;

  protected abstract createTopic(): Promise<TopicPublishHandle>;
  protected abstract encode(event: TEvent): EncodedMessage;
  protected abstract eventId(event: TEvent): string;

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
