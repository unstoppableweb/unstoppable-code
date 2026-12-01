// ---------------------------------------------------------------------------
// SMTP email transport (CAN-7959): the self-host default.
//
// Renders each event in-process and submits one message per recipient, in
// sequence, over one connection to the operator's server. Synchronous:
// `accepted` means the server accepted every recipient's message after DATA.
//
// Privacy: logs carry the event id, template, recipient count and failure
// reason only. Never an address, a name, a body or the server's response text
// (nodemailer puts the server's reply in `error.message`, so errors are
// classified here and never logged).
// ---------------------------------------------------------------------------

import { createTransport, type Transporter } from 'nodemailer';

import {
  personalizeRenderedEmail,
  type EmailSendRequested,
  type Recipient,
} from '@canopy/email-events';
import {
  createEmailRenderer,
  type EmailRenderer,
  type RenderedEmail,
} from '@canopy/email-templates';

import { getDefaultBrand } from '@/lib/brand';
import {
  readSmtpSettings,
  type SmtpSettings,
} from '@/lib/config/email-delivery';
import { loggerFor } from '@/lib/logger';
import { appCanonicalOrigin } from '@/lib/seo/site-origin';

import type {
  EmailSubmission,
  EmailSubmissionFailureReason,
  EmailTransport,
} from './email-transport';

const log = loggerFor('email/smtp');

/** Envelope and server failures that refuse the message itself. */
const REFUSAL_CODES: ReadonlySet<string> = new Set(['EENVELOPE', 'EMESSAGE']);

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

function classifySendError(error: unknown): EmailSubmissionFailureReason {
  const code = errorCode(error);
  if (code === 'ETIMEDOUT') return 'timeout';
  if (code !== undefined && REFUSAL_CODES.has(code)) return 'rejected';
  return 'error';
}

/** The nodemailer security options for exactly one `CANOPY_SMTP_SECURE` mode. */
function securityOptions(secure: SmtpSettings['secure']): {
  secure: boolean;
  requireTLS?: true;
  ignoreTLS?: true;
} {
  switch (secure) {
    case 'starttls':
      return { secure: false, requireTLS: true };
    case 'tls':
      return { secure: true };
    case 'none':
      // Never upgrade opportunistically, so the connection behaves the same
      // against every server.
      return { secure: false, ignoreTLS: true };
  }
}

type ConfiguredSmtpSettings = SmtpSettings & {
  readonly host: string;
  readonly fromAddress: string;
};

function isConfigured(
  settings: SmtpSettings,
): settings is ConfiguredSmtpSettings {
  return (
    settings.host !== undefined &&
    settings.host.length > 0 &&
    settings.fromAddress !== undefined &&
    settings.fromAddress.length > 0
  );
}

/**
 * A fresh single-connection pool per submit: every message of one event goes
 * over the same connection, and the pool's forced close ends a delivery in
 * progress when the deadline fires. Certificate verification is always on; a
 * private CA is supplied through `NODE_EXTRA_CA_CERTS`.
 */
function createTransporter(settings: ConfiguredSmtpSettings): Transporter {
  return createTransport({
    pool: true,
    maxConnections: 1,
    maxMessages: Number.MAX_SAFE_INTEGER,
    // A message whose connection dropped is never resent behind the caller's
    // back: the caller decides about retries.
    maxRequeues: 0,
    host: settings.host,
    port: settings.port,
    ...securityOptions(settings.secure),
    ...(settings.username === undefined
      ? {}
      : {
          auth: {
            user: settings.username,
            pass: settings.password ?? '',
          },
        }),
    tls: { rejectUnauthorized: true },
    connectionTimeout: settings.timeoutMs,
    greetingTimeout: settings.timeoutMs,
    socketTimeout: settings.timeoutMs,
    dnsTimeout: settings.timeoutMs,
    socketCloseTimeout: 0,
    logger: false,
    debug: false,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
}

interface SendContext {
  readonly transporter: Transporter;
  readonly rendered: RenderedEmail;
  readonly from: { name: string; address: string };
  readonly isCancelled: () => boolean;
}

/** Sends one personalized message per recipient, stopping at the first failure. */
async function sendToRecipients(
  recipients: readonly Recipient[],
  context: SendContext,
): Promise<EmailSubmission> {
  for (const recipient of recipients) {
    if (context.isCancelled()) return { status: 'failed', reason: 'timeout' };
    const message = personalizeRenderedEmail(context.rendered, {
      name: recipient.name,
    });
    try {
      const info: unknown = await context.transporter.sendMail({
        from: context.from,
        // Objects, never a concatenated string: nodemailer encodes the name
        // as a quoted or encoded word inside the header.
        to: { name: recipient.name ?? '', address: recipient.email },
        subject: message.subject,
        html: message.html,
        text: message.text,
      });
      if (!acceptedRecipient(info)) {
        return { status: 'failed', reason: 'rejected' };
      }
    } catch (error) {
      return { status: 'failed', reason: classifySendError(error) };
    }
  }
  return { status: 'accepted' };
}

/**
 * Each message has exactly one recipient, so any accepted entry is that
 * recipient. Matching the address text would misread an internationalized
 * domain, which nodemailer sends in its punycode form.
 */
function acceptedRecipient(info: unknown): boolean {
  if (typeof info !== 'object' || info === null) return false;
  if ('rejected' in info && Array.isArray(info.rejected)) {
    if (info.rejected.length > 0) return false;
  }
  return (
    'accepted' in info &&
    Array.isArray(info.accepted) &&
    info.accepted.length > 0
  );
}

function logOutcome(
  event: EmailSendRequested,
  submission: EmailSubmission,
): void {
  const fields = {
    eventId: event.eventId,
    template: event.payload.template,
    recipientCount: event.recipients.length,
  };
  if (submission.status === 'failed') {
    log.warn('email.smtp.failed', { ...fields, reason: submission.reason });
  } else {
    log.info('email.smtp.accepted', fields);
  }
}

async function submitOverSmtp(
  event: EmailSendRequested,
  renderer: EmailRenderer,
  brandDisplayName: string,
): Promise<EmailSubmission> {
  const settings = readSmtpSettings(process.env);
  if (!isConfigured(settings)) {
    return { status: 'failed', reason: 'not-configured' };
  }

  let cancelled = false;
  let transporter: Transporter | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const work = (async (): Promise<EmailSubmission> => {
    let rendered: RenderedEmail;
    try {
      rendered = await renderer.render(event);
    } catch {
      return { status: 'failed', reason: 'error' };
    }
    if (cancelled) return { status: 'failed', reason: 'timeout' };
    transporter = createTransporter(settings);
    return sendToRecipients(event.recipients, {
      transporter,
      rendered,
      from: {
        name: settings.fromName ?? brandDisplayName,
        address: settings.fromAddress,
      },
      isCancelled: () => cancelled,
    });
  })();

  const deadline = new Promise<EmailSubmission>((resolve) => {
    timer = setTimeout(() => {
      cancelled = true;
      resolve({ status: 'failed', reason: 'timeout' });
    }, settings.timeoutMs);
  });

  try {
    return await Promise.race([work, deadline]);
  } catch {
    return { status: 'failed', reason: 'error' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // Forced: a delivery still in flight when the deadline fired is ended
    // rather than left running behind a `failed` result.
    transporter?.close({ force: true });
    // The losing side of the race settles later; it must never surface as an
    // unhandled rejection. `work` only resolves, but keep the guard.
    work.catch(() => undefined);
  }
}

/** The SMTP transport. Settings are read per submit; `submit` never throws. */
export function createSmtpEmailTransport(): EmailTransport {
  const brand = getDefaultBrand();
  const brandDisplayName = brand.displayName;
  const origin = appCanonicalOrigin();
  const renderer = createEmailRenderer({
    brandDisplayName,
    publicBaseUrl: origin,
    // The install's own brand icon, so its mail loads nothing from our domain.
    logoUrl: new URL(brand.assets.webIconPngUrl, origin).toString(),
    subjectPrefix: null,
  });
  return {
    id: 'smtp',
    delivery: 'synchronous',
    async submit(event) {
      let submission: EmailSubmission;
      try {
        submission = await submitOverSmtp(event, renderer, brandDisplayName);
      } catch {
        submission = { status: 'failed', reason: 'error' };
      }
      logOutcome(event, submission);
      return submission;
    },
  };
}
