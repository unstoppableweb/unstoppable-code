import type { EmailSendRequested } from '@canopy/email-events';
import { safeErrorMeta } from '@canopy/backend-logging';

import { effectiveEmailTransport } from '@/lib/config/email-delivery';
import { parseProfile } from '@/lib/config/env';
import type { EmailTransportId } from '@/lib/config/env-schema';
import { loggerFor } from '@/lib/logger';

import type {
  EmailDeliveryMode,
  EmailSubmission,
  EmailTransport,
} from './email-transport';

const log = loggerFor('email/transport');

export function currentEmailTransportId(): EmailTransportId {
  return effectiveEmailTransport(parseProfile(process.env), process.env);
}

export function currentEmailDeliveryMode(): EmailDeliveryMode {
  return currentEmailTransportId() === 'pubsub' ? 'queued' : 'synchronous';
}

async function loadTransport(id: EmailTransportId): Promise<EmailTransport> {
  switch (id) {
    case 'smtp': {
      const { createSmtpEmailTransport } =
        await import('./smtp-email-transport');
      return createSmtpEmailTransport();
    }
    case 'console': {
      const { createConsoleEmailTransport } =
        await import('./console-email-transport');
      return createConsoleEmailTransport();
    }
    case 'pubsub': {
      const { createPubSubEmailTransport } =
        await import('./pubsub-email-transport');
      return createPubSubEmailTransport();
    }
  }
}

let cached: {
  id: EmailTransportId;
  transport: Promise<EmailTransport>;
} | null = null;

export function getEmailTransport(): Promise<EmailTransport> {
  const id = currentEmailTransportId();
  if (cached?.id === id) return cached.transport;
  const transport = loadTransport(id);
  const entry = { id, transport };
  cached = entry;
  transport.catch(() => {
    if (cached === entry) cached = null;
  });
  return transport;
}

export async function submitEmailEvent(
  event: EmailSendRequested,
): Promise<EmailSubmission> {
  let transport: EmailTransport;
  try {
    transport = await getEmailTransport();
  } catch (error) {
    log.error('email.transport.load_failed', {
      eventId: event.eventId,
      template: event.payload.template,
      transport: currentEmailTransportId(),
      ...safeErrorMeta(error),
    });
    return { status: 'failed', reason: 'error' };
  }
  return transport.submit(event);
}
