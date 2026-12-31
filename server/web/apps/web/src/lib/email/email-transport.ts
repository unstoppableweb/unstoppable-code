import type { EmailSendRequested } from '@canopy/email-events';

import type { EmailTransportId } from '@/lib/config/env-schema';

export { EMAIL_SUBMIT_MAX_TIMEOUT_MS } from '@/lib/config/env-schema';

export type EmailDeliveryMode = 'synchronous' | 'queued';

export type EmailSubmissionFailureReason =
  | 'timeout'
  | 'rejected'
  | 'not-configured'
  | 'error';

export type EmailSubmission =
  | { readonly status: 'accepted' }
  | { readonly status: 'disabled' }
  | {
      readonly status: 'failed';
      readonly reason: EmailSubmissionFailureReason;
    };

export type SubmitEmailEvent = (
  event: EmailSendRequested,
) => Promise<EmailSubmission>;

export interface EmailTransport {
  readonly id: EmailTransportId;
  readonly delivery: EmailDeliveryMode;
  submit: SubmitEmailEvent;
}
