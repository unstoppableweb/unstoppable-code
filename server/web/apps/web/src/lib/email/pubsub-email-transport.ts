import type { PublishResult } from '@canopy/pubsub';

import type {
  EmailSubmission,
  EmailTransport,
} from '@/lib/email/email-transport';

import { email } from '@/hosted/registry';

function toSubmission(result: PublishResult): EmailSubmission {
  switch (result.status) {
    case 'published':
      return { status: 'accepted' };
    case 'disabled':
      return { status: 'disabled' };
    case 'failed':
      return { status: 'failed', reason: 'error' };
  }
}

export function createPubSubEmailTransport(): EmailTransport {
  return {
    id: 'pubsub',
    delivery: 'queued',
    async submit(event) {
      try {
        return toSubmission(await email.publish(event));
      } catch {
        return { status: 'failed', reason: 'error' };
      }
    },
  };
}
