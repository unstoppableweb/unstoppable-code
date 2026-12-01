// ---------------------------------------------------------------------------
// Billing email recipient resolution (CAN-1546 / G7).
//
// Maps a `LedgerOwner` to the set of `EmailRecipient`s that should receive a
// billing notification:
//   - user owner → the single user's email;
//   - org owner  → every org OWNER/ADMIN (multi-admin awareness).
//
// Launch-template event construction and publishing are delegated to the
// domain-neutral transactional email sender under `lib/email/`.
//
// SERVER-ONLY. Reuses `prisma` + the ledger owner discriminator.
// ---------------------------------------------------------------------------

import {
  isLaunchEmailTemplate,
  MAX_EMAIL_IDENTIFIER_LENGTH,
  MAX_REASON_LENGTH,
} from '@canopy/email-events';
import { safeErrorMeta } from '@canopy/backend-logging';

import { prisma } from '@/lib/prisma';
import type { WebLogger } from '@/lib/logger';

import type { EmailRecipient } from '../email/email-service';
import type { SubmitEmailEvent } from '../email/email-transport';
import { submitEmailEvent } from '../email/email-transport-composition';
import { makeTransactionalEmailSender } from '../email/transactional-email';

import {
  enqueueBillingEmail,
  type BillingEmailOwnerContext,
  type BillingEmailTemplates,
} from './billing-email';
import {
  PERSONAL_BILLING_PATH,
  organizationBillingPath,
  publicAppBaseUrl,
} from './billing-page-path';
import { isUserOwner, type LedgerOwner } from './ledger-types';

/**
 * Build a recipient from a raw email/name pair. Drops blank emails and treats a
 * whitespace-only display name as absent, so trimmed-blank names never reach the
 * transport as odd display strings.
 */
function toRecipient(
  email: string | null | undefined,
  name: string | null | undefined,
): EmailRecipient | null {
  const trimmedEmail = email?.trim();
  if (!trimmedEmail) {
    return null;
  }
  const trimmedName = name?.trim();
  return trimmedName
    ? { email: trimmedEmail, name: trimmedName }
    : { email: trimmedEmail };
}

/**
 * Resolve the billing-email recipients for `owner`.
 *
 * User owner → `[{ email, name? }]` for the user (empty if the user or their
 * email is gone). Org owner → all OWNER/ADMIN members' emails. Empty emails are
 * filtered; returns `[]` when nothing resolves.
 */
export async function resolveOwnerRecipients(
  owner: LedgerOwner,
): Promise<EmailRecipient[]> {
  if (isUserOwner(owner)) {
    const user = await prisma.user.findUnique({
      where: { id: owner.userId },
      select: { email: true, name: true },
    });
    const recipient = toRecipient(user?.email, user?.name);
    return recipient ? [recipient] : [];
  }

  const admins = await prisma.organizationUser.findMany({
    where: {
      organizationId: owner.organizationId,
      role: { in: ['OWNER', 'ADMIN'] },
    },
    select: { user: { select: { email: true, name: true } } },
  });

  const recipients: EmailRecipient[] = [];
  for (const membership of admins) {
    const recipient = toRecipient(membership.user.email, membership.user.name);
    if (recipient) {
      recipients.push(recipient);
    }
  }
  return recipients;
}

/**
 * Resolve which account a billing email concerns, so the worker can name it
 * and link to its billing page.
 *
 * Never throws: an org lookup failure (or a missing/deleted org) still yields
 * an organization context with `organizationName: null`, so the receipt is sent
 * and reads "your organization" instead of being dropped. A missing app origin
 * yields `billingUrl: null`, which the worker replaces with its default link.
 */
export async function resolveBillingEmailOwnerContext(
  owner: LedgerOwner,
  log?: WebLogger,
): Promise<BillingEmailOwnerContext> {
  const base = publicAppBaseUrl();
  if (isUserOwner(owner)) {
    return {
      ownerType: 'personal',
      organizationName: null,
      billingUrl: base === null ? null : `${base}${PERSONAL_BILLING_PATH}`,
    };
  }

  try {
    const organization = await prisma.organization.findUnique({
      where: { id: owner.organizationId },
      select: { name: true, externalId: true },
    });
    const name = organization?.name.trim() ?? '';
    return {
      ownerType: 'organization',
      organizationName: name.length > 0 ? name : null,
      billingUrl:
        base === null || organization == null
          ? null
          : `${base}${organizationBillingPath(organization.externalId)}`,
    };
  } catch (error) {
    log?.warn('Failed to resolve billing email organization', {
      publishStatus: 'owner_context_degraded',
      organizationId: owner.organizationId,
      error,
    });
    return {
      ownerType: 'organization',
      organizationName: null,
      billingUrl: null,
    };
  }
}

/**
 * Best-effort billing-email enqueue: resolves `owner`'s recipients, skips when
 * there are none, and swallows every error (recipient lookup or enqueue) so a
 * notification failure can never break the money-moving flow that called it.
 */
export type BillingEmailEnqueueOutcome =
  | 'enqueued'
  | 'not-enqueued'
  | 'uncertain';

export type SafeEnqueueBillingEmail = <K extends keyof BillingEmailTemplates>(
  owner: LedgerOwner,
  template: K,
  data: BillingEmailTemplates[K],
) => Promise<BillingEmailEnqueueOutcome>;

interface GenericBillingEmailRoute {
  templateKey: string;
  businessKey(data: unknown): string;
  templateData(data: unknown): unknown;
}

function paymentMethodRemovedData(
  data: unknown,
): BillingEmailTemplates['payment-method-removed'] {
  if (
    typeof data !== 'object' ||
    data === null ||
    !('paymentMethodId' in data) ||
    typeof data.paymentMethodId !== 'string' ||
    !('cardBrand' in data) ||
    (typeof data.cardBrand !== 'string' && data.cardBrand !== null) ||
    !('cardLast4' in data) ||
    (typeof data.cardLast4 !== 'string' && data.cardLast4 !== null)
  ) {
    throw new Error('Invalid payment-method-removed email data');
  }
  return {
    paymentMethodId: data.paymentMethodId,
    cardBrand: data.cardBrand,
    cardLast4: data.cardLast4,
  };
}

function creditsExpiringSoonData(
  data: unknown,
): BillingEmailTemplates['credits-expiring-soon'] {
  if (
    typeof data !== 'object' ||
    data === null ||
    !('creditLotExternalId' in data) ||
    typeof data.creditLotExternalId !== 'string' ||
    !('creditsRemaining' in data) ||
    typeof data.creditsRemaining !== 'number' ||
    !Number.isFinite(data.creditsRemaining) ||
    data.creditsRemaining <= 0 ||
    !('expiresAt' in data) ||
    typeof data.expiresAt !== 'string'
  ) {
    throw new Error('Invalid credits-expiring-soon email data');
  }
  return {
    creditLotExternalId: data.creditLotExternalId,
    creditsRemaining: data.creditsRemaining,
    expiresAt: data.expiresAt,
  };
}

function ownerContextData(data: object): BillingEmailOwnerContext {
  if (
    !('ownerContext' in data) ||
    typeof data.ownerContext !== 'object' ||
    data.ownerContext === null
  ) {
    throw new Error('Invalid billing email owner context');
  }
  const context = data.ownerContext;
  if (
    !('ownerType' in context) ||
    (context.ownerType !== 'personal' &&
      context.ownerType !== 'organization') ||
    !('organizationName' in context) ||
    (typeof context.organizationName !== 'string' &&
      context.organizationName !== null) ||
    !('billingUrl' in context) ||
    (typeof context.billingUrl !== 'string' && context.billingUrl !== null)
  ) {
    throw new Error('Invalid billing email owner context');
  }
  return {
    ownerType: context.ownerType,
    organizationName: context.organizationName,
    billingUrl: context.billingUrl,
  };
}

function topUpAmountUsd(data: object): number {
  if (
    !('amountUsd' in data) ||
    typeof data.amountUsd !== 'number' ||
    !Number.isFinite(data.amountUsd) ||
    data.amountUsd < 0
  ) {
    throw new Error('Invalid top-up email amount');
  }
  return data.amountUsd;
}

function topUpPaymentIntentId(data: object): string {
  if (
    !('paymentIntentId' in data) ||
    typeof data.paymentIntentId !== 'string' ||
    data.paymentIntentId.trim().length === 0
  ) {
    throw new Error('Invalid top-up email payment intent');
  }
  return data.paymentIntentId;
}

function topUpReceiptData(
  data: unknown,
): BillingEmailTemplates['top-up-receipt'] {
  if (typeof data !== 'object' || data === null) {
    throw new Error('Invalid top-up receipt email data');
  }
  return {
    amountUsd: topUpAmountUsd(data),
    paymentIntentId: topUpPaymentIntentId(data),
    ownerContext: ownerContextData(data),
  };
}

function topUpFailedData(
  data: unknown,
): BillingEmailTemplates['top-up-failed'] {
  if (
    typeof data !== 'object' ||
    data === null ||
    !('reason' in data) ||
    (typeof data.reason !== 'string' && data.reason !== null)
  ) {
    throw new Error('Invalid top-up-failed email data');
  }
  return {
    amountUsd: topUpAmountUsd(data),
    paymentIntentId: topUpPaymentIntentId(data),
    // Trimmed to the event limit so an unusually long provider message can't
    // push the payload past the worker's schema and drop the email; only the
    // mapped phrase is ever rendered.
    reason:
      data.reason === null ? null : data.reason.slice(0, MAX_REASON_LENGTH),
    ownerContext: ownerContextData(data),
  };
}

function autoTopUpDisabledData(
  data: unknown,
): Extract<
  BillingEmailTemplates['auto-top-up-disabled'],
  { reason: 'card_declined' | 'no_saved_card' }
> {
  if (
    typeof data !== 'object' ||
    data === null ||
    !('reason' in data) ||
    (data.reason !== 'card_declined' && data.reason !== 'no_saved_card') ||
    !('paymentIntentId' in data) ||
    (data.paymentIntentId !== null &&
      (typeof data.paymentIntentId !== 'string' ||
        data.paymentIntentId.trim().length === 0 ||
        data.paymentIntentId.length > MAX_EMAIL_IDENTIFIER_LENGTH)) ||
    !('transitionId' in data) ||
    typeof data.transitionId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      data.transitionId,
    )
  ) {
    throw new Error('Invalid auto-top-up-disabled email data');
  }
  return {
    reason: data.reason,
    paymentIntentId: data.paymentIntentId,
    transitionId: data.transitionId,
    ownerContext: ownerContextData(data),
  };
}

function isDeferredChargebackDisable(data: unknown): boolean {
  return (
    typeof data === 'object' &&
    data !== null &&
    'reason' in data &&
    data.reason === 'chargeback'
  );
}

/** The worker-owned `owner` + `billingUrl` shape for top-up templates. */
function workerOwnerFields(context: BillingEmailOwnerContext): {
  owner: { type: 'personal' } | { type: 'organization'; name: string | null };
  billingUrl: string | null;
} {
  return {
    owner:
      context.ownerType === 'personal'
        ? { type: 'personal' }
        : { type: 'organization', name: context.organizationName },
    billingUrl: context.billingUrl,
  };
}

type GenericBillingEmailTemplate =
  | 'payment-method-removed'
  | 'credits-expiring-soon'
  | 'top-up-receipt'
  | 'auto-top-up-receipt'
  | 'top-up-failed'
  | 'auto-top-up-disabled';

/** Deferred billing templates that now publish through the open Avro branch. */
export const GENERIC_BILLING_EMAIL_ROUTES: Record<
  GenericBillingEmailTemplate,
  GenericBillingEmailRoute
> = {
  'payment-method-removed': {
    templateKey: 'payment-method-removed',
    businessKey(data) {
      return paymentMethodRemovedData(data).paymentMethodId;
    },
    templateData(data) {
      const { cardBrand, cardLast4 } = paymentMethodRemovedData(data);
      return { cardBrand, cardLast4 };
    },
  },
  'credits-expiring-soon': {
    templateKey: 'credits-expiring-soon',
    businessKey(data) {
      return creditsExpiringSoonData(data).creditLotExternalId;
    },
    templateData(data) {
      const { creditsRemaining, expiresAt } = creditsExpiringSoonData(data);
      return { creditsRemaining, expiresAt };
    },
  },
  // The AI credit top-up keys keep their launch names. The generic key
  // namespace is separate, and the dedupe granularity (one email per
  // PaymentIntent) matches the closed branch they replace.
  'top-up-receipt': {
    templateKey: 'top-up-receipt',
    businessKey(data) {
      return topUpReceiptData(data).paymentIntentId;
    },
    templateData(data) {
      const { amountUsd, paymentIntentId, ownerContext } =
        topUpReceiptData(data);
      return { amountUsd, paymentIntentId, ...workerOwnerFields(ownerContext) };
    },
  },
  'auto-top-up-receipt': {
    templateKey: 'auto-top-up-receipt',
    businessKey(data) {
      return topUpReceiptData(data).paymentIntentId;
    },
    templateData(data) {
      const { amountUsd, paymentIntentId, ownerContext } =
        topUpReceiptData(data);
      return { amountUsd, paymentIntentId, ...workerOwnerFields(ownerContext) };
    },
  },
  'top-up-failed': {
    templateKey: 'top-up-failed',
    businessKey(data) {
      return topUpFailedData(data).paymentIntentId;
    },
    templateData(data) {
      const { amountUsd, reason, ownerContext } = topUpFailedData(data);
      return { amountUsd, reason, ...workerOwnerFields(ownerContext) };
    },
  },
  'auto-top-up-disabled': {
    templateKey: 'auto-top-up-disabled',
    businessKey(data) {
      return autoTopUpDisabledData(data).transitionId;
    },
    templateData(data) {
      const { reason, paymentIntentId, ownerContext } =
        autoTopUpDisabledData(data);
      return {
        reason,
        paymentIntentId,
        ...workerOwnerFields(ownerContext),
      };
    },
  },
};

function genericBillingEmailRoute(
  template: keyof BillingEmailTemplates,
): GenericBillingEmailRoute | undefined {
  switch (template) {
    case 'payment-method-removed':
    case 'credits-expiring-soon':
    case 'top-up-receipt':
    case 'auto-top-up-receipt':
    case 'top-up-failed':
    case 'auto-top-up-disabled':
      return GENERIC_BILLING_EMAIL_ROUTES[template];
    default:
      return undefined;
  }
}

/**
 * Build the shared `safeEnqueueBillingEmail` used by every billing service. This
 * replaces what was five verbatim copies (charge / credit-expiry /
 * auto-top-up / payment-method), each differing only in its captured logger, so
 * the resolve → skip-when-empty → swallow-and-log contract stays in one place and
 * can't drift between touchpoints. The caller passes its own scoped logger.
 */
export function makeSafeEnqueueBillingEmail(
  log: WebLogger,
  submit?: SubmitEmailEvent,
  now?: () => Date,
): SafeEnqueueBillingEmail {
  return async (owner, template, data) => {
    let published = false;
    let uncertain = false;
    const sendTransactionalEmail = makeTransactionalEmailSender({
      log,
      now,
      submit: async (event) => {
        try {
          const result = await (submit ?? submitEmailEvent)(event);
          if (result.status === 'accepted') {
            published = true;
          } else if (result.status === 'failed') {
            // A transport cannot always distinguish a failure before the
            // hand-off from an acknowledgement lost after it (a Pub/Sub ack,
            // or an SMTP reply after DATA).
            uncertain = true;
          }
          return result;
        } catch (error) {
          uncertain = true;
          throw error;
        }
      },
    });
    const publishOutcome = (): BillingEmailEnqueueOutcome => {
      if (uncertain) return 'uncertain';
      if (published) return 'enqueued';
      return 'not-enqueued';
    };

    try {
      const recipients = await resolveOwnerRecipients(owner);
      if (recipients.length === 0) {
        return 'not-enqueued';
      }

      // Chargeback delivery is intentionally deferred. Keep the existing
      // logger-only seam explicit so adding the eligible generic route below
      // cannot accidentally turn the legacy chargeback payload into an email.
      if (
        template === 'auto-top-up-disabled' &&
        isDeferredChargebackDisable(data)
      ) {
        enqueueBillingEmail(template, recipients, data);
        return 'enqueued';
      }

      // Generic routes are checked first: the top-up keys share their names
      // with closed launch branches, which would otherwise win.
      const genericRoute = genericBillingEmailRoute(template);
      if (genericRoute !== undefined) {
        await sendTransactionalEmail('generic-template', recipients, {
          templateKey: genericRoute.templateKey,
          templateDataJson: JSON.stringify(genericRoute.templateData(data)),
          businessKey: genericRoute.businessKey(data),
        });
        return publishOutcome();
      }

      if (isLaunchEmailTemplate(template)) {
        await sendTransactionalEmail(template, recipients, data);
        return publishOutcome();
      }

      enqueueBillingEmail(template, recipients, data);
      return 'enqueued';
    } catch (error) {
      log.warn('Failed to enqueue billing email', {
        template,
        recipientCount: 0,
        publishStatus: 'recipient_resolution_failed',
        ...safeErrorMeta(error),
      });
      return uncertain ? 'uncertain' : 'not-enqueued';
    }
  };
}
