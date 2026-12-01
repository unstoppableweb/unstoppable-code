import 'server-only';
import { PubSub, type PublishOptions } from '@google-cloud/pubsub';
import type { PublishResult } from '@canopy/pubsub';
import { loggerFor } from '@/lib/logger';
import {
  SlackReplyPublisher,
  readSlackReplyPublisherConfig,
  type SlackReplyJob,
  type SlackReplyPubSubClient,
} from './reply-publisher';

let publisher: SlackReplyPublisher | undefined;
let pubsub: PubSub | undefined;

function createClient(projectId: string): SlackReplyPubSubClient {
  pubsub ??= new PubSub({ projectId });
  const client = pubsub;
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

function getSlackReplyPublisher(): SlackReplyPublisher {
  publisher ??= new SlackReplyPublisher(
    readSlackReplyPublisherConfig(process.env),
    loggerFor('slack/reply-publisher'),
    createClient,
  );
  return publisher;
}

export function publishSlackReplyJob(
  job: SlackReplyJob,
): Promise<PublishResult> {
  return getSlackReplyPublisher().publish(job);
}

/** Closes the reply publisher's own Pub/Sub client, on worker shutdown. */
export async function closeSlackReplyPublisher(): Promise<void> {
  const client = pubsub;
  pubsub = undefined;
  await client?.close();
}
