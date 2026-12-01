import 'server-only';
import { PubSub, type PublishOptions } from '@google-cloud/pubsub';
import type { PublishResult } from '@canopy/pubsub';
import { loggerFor } from '@/lib/logger';
import {
  SlackDispatchPublisher,
  readSlackDispatchPublisherConfig,
  type SlackDispatchJob,
  type SlackDispatchPubSubClient,
} from './dispatch-publisher';

let publisher: SlackDispatchPublisher | undefined;

function createClient(projectId: string): SlackDispatchPubSubClient {
  const client = new PubSub({ projectId });
  return {
    topic(name, options) {
      const publishOptions: PublishOptions = {
        gaxOpts: {
          retry: options.gaxOpts.retry,
          timeout: options.gaxOpts.timeout,
        },
      };
      return client.topic(name, publishOptions);
    },
  };
}

function getSlackDispatchPublisher(): SlackDispatchPublisher {
  publisher ??= new SlackDispatchPublisher(
    readSlackDispatchPublisherConfig(process.env),
    loggerFor('slack/dispatch-publisher'),
    createClient,
  );
  return publisher;
}

export function publishSlackDispatchJob(
  job: SlackDispatchJob,
): Promise<PublishResult> {
  return getSlackDispatchPublisher().publish(job);
}

/** Whether a publish would reach Pub/Sub; the sweeper skips republishing when not. */
export function isSlackDispatchPublishingEnabled(): boolean {
  return getSlackDispatchPublisher().isEnabled;
}
