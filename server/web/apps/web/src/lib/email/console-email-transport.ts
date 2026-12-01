// ---------------------------------------------------------------------------
// Console email transport (CAN-7959): development only.
//
// Renders each event and prints one message per recipient (address, subject
// and text body) to stdout. Never a default: chosen only by setting
// `CANOPY_EMAIL_TRANSPORT=console`; the boot check refuses it in production,
// and `submit` refuses to print there too. Because it prints addresses and bodies on purpose, it writes to
// stdout directly; the structured logger would redact them.
// ---------------------------------------------------------------------------

import {
  personalizeRenderedEmail,
  type EmailSendRequested,
} from '@canopy/email-events';
import { createEmailRenderer } from '@canopy/email-templates';

import { getDefaultBrand } from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import { appCanonicalOrigin } from '@/lib/seo/site-origin';

import type { EmailSubmission, EmailTransport } from './email-transport';

const log = loggerFor('email/console');

function formatMessage(
  event: EmailSendRequested,
  to: string,
  subject: string,
  text: string,
): string {
  return [
    `--- email ${event.eventId} (${event.payload.template}) ---`,
    `To: ${to}`,
    `Subject: ${subject}`,
    '',
    text,
    '--- end email ---',
    '',
  ].join('\n');
}

/** The console transport. `submit` never throws. */
export function createConsoleEmailTransport(): EmailTransport {
  const brand = getDefaultBrand();
  const origin = appCanonicalOrigin();
  const renderer = createEmailRenderer({
    brandDisplayName: brand.displayName,
    publicBaseUrl: origin,
    logoUrl: new URL(brand.assets.webIconPngUrl, origin).toString(),
    subjectPrefix: null,
  });
  return {
    id: 'console',
    delivery: 'synchronous',
    async submit(event): Promise<EmailSubmission> {
      const fields = {
        eventId: event.eventId,
        template: event.payload.template,
        recipientCount: event.recipients.length,
      };
      // The boot check runs only in the container entrypoint, so a production
      // server started any other way must not print codes either.
      if (process.env.NODE_ENV === 'production') {
        log.warn('email.console.failed', { ...fields, reason: 'production' });
        return { status: 'failed', reason: 'not-configured' };
      }
      try {
        const rendered = await renderer.render(event);
        for (const recipient of event.recipients) {
          const message = personalizeRenderedEmail(rendered, {
            name: recipient.name,
          });
          process.stdout.write(
            formatMessage(
              event,
              recipient.email,
              message.subject,
              message.text,
            ),
          );
        }
      } catch {
        log.warn('email.console.failed', { ...fields, reason: 'error' });
        return { status: 'failed', reason: 'error' };
      }
      log.info('email.console.accepted', fields);
      return { status: 'accepted' };
    },
  };
}
