import { PubSub } from '@google-cloud/pubsub';
import type { PublishResult } from '@canopy/pubsub';
import { loggerFor } from '@/lib/logger';
import {
  DigestJobPublisher,
  readDigestJobPublisherConfig,
  type DigestJobPubSubClient,
} from './digest-job-publisher';
import type { DigestJobEvent } from './job-event';

let publisher: DigestJobPublisher | undefined;

function createClient(projectId: string): DigestJobPubSubClient {
  return new PubSub({ projectId });
}

export function getDigestJobPublisher(): DigestJobPublisher {
  publisher ??= new DigestJobPublisher(
    readDigestJobPublisherConfig(process.env),
    loggerFor('digests/publisher'),
    createClient,
  );
  return publisher;
}

export function publishDigestJob(
  event: DigestJobEvent,
): Promise<PublishResult> {
  return getDigestJobPublisher().publish(event);
}
