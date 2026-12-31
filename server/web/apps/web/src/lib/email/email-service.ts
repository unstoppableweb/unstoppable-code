import { loggerFor } from '@/lib/logger';

const log = loggerFor('email');

export interface EmailRecipient {
  email: string;
  name?: string;
}

export interface EmailMessage<TData = unknown> {
  template: string;
  to: EmailRecipient[];
  data: TData;
  metadata?: Record<string, string>;
}

export function enqueueEmail<TData>(message: EmailMessage<TData>): void {
  log.info('email.enqueued', {
    template: message.template,
    recipientCount: message.to.length,
    ...(message.metadata ? { metadata: message.metadata } : {}),
  });
}
