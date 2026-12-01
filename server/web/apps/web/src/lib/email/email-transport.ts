// ---------------------------------------------------------------------------
// The email transport port (CAN-7959).
//
// Every email the web app sends leaves through one `EmailTransport`, chosen by
// `email-transport-composition.ts`: SMTP (the self-host default), console
// (opt-in, development only) or Pub/Sub (ours, behind `src/hosted/`). Types
// only: nothing here imports either side of the boundary.
// ---------------------------------------------------------------------------

import type { EmailSendRequested } from '@canopy/email-events';

import type { EmailTransportId } from '@/lib/config/env-schema';

export { EMAIL_SUBMIT_MAX_TIMEOUT_MS } from '@/lib/config/env-schema';

/**
 * `synchronous`: `accepted` means the message reached the receiving server,
 * so a failure is the caller's to report. `queued`: `accepted` means a
 * durable queue took it; delivery happens later and is retried there.
 */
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
  /** Finishes within `EMAIL_SUBMIT_MAX_TIMEOUT_MS`; never throws. */
  submit: SubmitEmailEvent;
}
