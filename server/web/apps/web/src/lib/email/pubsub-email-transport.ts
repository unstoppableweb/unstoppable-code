// ---------------------------------------------------------------------------
// Pub/Sub email transport (CAN-7959): the hosted default.
//
// Publishes the event to the email topic; `apps/email-worker` renders and
// delivers it later and retries there, so the transport is `queued`. The
// publisher keeps its own log events (`billing.email.publish` with
// `publishStatus`), which hosted dashboards match on.
// ---------------------------------------------------------------------------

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

/** The Pub/Sub transport. `submit` never throws. */
export function createPubSubEmailTransport(): EmailTransport {
  return {
    id: 'pubsub',
    delivery: 'queued',
    async submit(event) {
      try {
        return toSubmission(await email.publish(event));
      } catch {
        // The publisher swallows its own failures; this only guards the
        // port's never-throws contract.
        return { status: 'failed', reason: 'error' };
      }
    },
  };
}
