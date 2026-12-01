import {
  buildEventIdForPayload,
  EMAIL_BRAND,
  EMAIL_EVENT_TYPE,
  EMAIL_PRODUCER,
  EMAIL_SCHEMA_VERSION,
  EmailPayloadSchema,
  MAX_RECIPIENTS_PER_EVENT,
  MAX_RECIPIENT_NAME_LENGTH,
  RecipientSchema,
  type EmailPayload,
  type EmailSendRequested,
  type LaunchEmailTemplate,
  type Recipient,
} from '@canopy/email-events';
import { safeErrorMeta } from '@canopy/backend-logging';

import type { WebLogger } from '@/lib/logger';

import type { EmailRecipient } from './email-service';
import type { SubmitEmailEvent } from './email-transport';
import { submitEmailEvent } from './email-transport-composition';

interface BuildEmailEventsInput {
  data: unknown;
  occurredAt: string;
  recipients: EmailRecipient[];
  template: LaunchEmailTemplate;
}

interface TransactionalEmailSenderOptions {
  log: WebLogger;
  requireDelivery?: boolean;
  now?: () => Date;
  submit?: SubmitEmailEvent;
}

export type TransactionalEmailSender = (
  template: LaunchEmailTemplate,
  recipients: EmailRecipient[],
  data: unknown,
) => Promise<void>;

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function normalizeName(name: string | undefined): string | null {
  const trimmed = name?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return null;
  }
  const truncated = trimmed.slice(0, MAX_RECIPIENT_NAME_LENGTH).trim();
  return truncated.length === 0 ? null : truncated;
}

/**
 * Normalize a publisher recipient set independently of its source order.
 * Invalid addresses are dropped, addresses are lowercased, and a deterministic
 * name winner is selected for duplicate addresses.
 */
export function normalizeRecipients(recipients: EmailRecipient[]): Recipient[] {
  const candidates: Recipient[] = [];
  for (const recipient of recipients) {
    const candidate = {
      email: recipient.email.trim().toLowerCase(),
      name: normalizeName(recipient.name),
    };
    const parsed = RecipientSchema.safeParse(candidate);
    if (parsed.success) {
      candidates.push(parsed.data);
    }
  }

  candidates.sort((left, right) => {
    const emailOrder = compareStrings(left.email, right.email);
    if (emailOrder !== 0) {
      return emailOrder;
    }
    if (left.name === null) {
      return right.name === null ? 0 : 1;
    }
    if (right.name === null) {
      return -1;
    }
    return compareStrings(left.name, right.name);
  });

  const unique: Recipient[] = [];
  let previousEmail: string | undefined;
  for (const candidate of candidates) {
    if (candidate.email !== previousEmail) {
      unique.push(candidate);
      previousEmail = candidate.email;
    }
  }
  return unique;
}

/** Partition an already normalized recipient set into contract-sized batches. */
export function chunkRecipients(recipients: Recipient[]): Recipient[][] {
  const chunks: Recipient[][] = [];
  for (
    let index = 0;
    index < recipients.length;
    index += MAX_RECIPIENTS_PER_EVENT
  ) {
    chunks.push(recipients.slice(index, index + MAX_RECIPIENTS_PER_EVENT));
  }
  return chunks;
}

function parseLaunchPayload(
  template: LaunchEmailTemplate,
  data: unknown,
): EmailPayload {
  const fields =
    typeof data === 'object' && data !== null && !Array.isArray(data)
      ? data
      : {};
  return EmailPayloadSchema.parse({ ...fields, template });
}

/** Build deterministic, validated events for a launch email. */
export function buildEmailEvents(
  input: BuildEmailEventsInput,
): EmailSendRequested[] {
  const payload = parseLaunchPayload(input.template, input.data);
  const chunks = chunkRecipients(normalizeRecipients(input.recipients));

  return chunks.map((recipients, chunkIndex) => ({
    schemaVersion: EMAIL_SCHEMA_VERSION,
    eventId: buildEventIdForPayload(payload, chunkIndex),
    eventType: EMAIL_EVENT_TYPE,
    occurredAt: input.occurredAt,
    producer: EMAIL_PRODUCER,
    brand: EMAIL_BRAND,
    recipients,
    payload,
  }));
}

function currentDate(): Date {
  return new Date();
}

/** Build a domain-neutral, best-effort transactional email sender. */
export function makeTransactionalEmailSender({
  log,
  requireDelivery = false,
  submit = submitEmailEvent,
  now = currentDate,
}: TransactionalEmailSenderOptions): TransactionalEmailSender {
  async function submitEventSafely(event: EmailSendRequested): Promise<void> {
    try {
      const result = await submit(event);
      if (requireDelivery && result.status !== 'accepted')
        throw new Error('Email publication unavailable');
    } catch (error) {
      log.warn('Transactional email publish failed', {
        eventId: event.eventId,
        template: event.payload.template,
        recipientCount: event.recipients.length,
        publishStatus: 'failed',
        ...safeErrorMeta(error),
      });
      if (requireDelivery)
        throw new Error('Email publication unavailable', { cause: error });
    }
  }

  return async function sendTransactionalEmail(
    template,
    recipients,
    data,
  ): Promise<void> {
    let events: EmailSendRequested[];
    try {
      events = buildEmailEvents({
        template,
        recipients,
        data,
        occurredAt: now().toISOString(),
      });
    } catch (error) {
      log.warn('Transactional email publish skipped', {
        template,
        recipientCount: recipients.length,
        publishStatus: 'invalid_event',
        ...safeErrorMeta(error),
      });
      if (requireDelivery) throw new Error('Invalid email publication');
      return;
    }

    await Promise.all(events.map(submitEventSafely));
  };
}
