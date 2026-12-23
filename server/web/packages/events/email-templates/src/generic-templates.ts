import {
  MAX_EMAIL_IDENTIFIER_LENGTH,
  MAX_EMAIL_URL_LENGTH,
  MAX_REASON_LENGTH,
  type GenericTemplatePayload,
} from '@canopy/email-events';
import { z } from 'zod';

import {
  billingCtaHref,
  billingOwnerCopy,
  billingOwnerSchema,
  billingUrlSchema,
} from './billing-owner-copy';
import { mapFailureReason } from './failure-reason';
import { collapseHeaderText, ellipsize } from './header-text';
import { formatCredits, formatPeriodDate, formatUsd } from './formatting';
import { PermanentEmailError } from './permanent-error';
import { RETIRED_GENERIC_TEMPLATE_KEYS } from './retired-templates';
import type { TemplateContext } from './template-model';
import type { DetailRow, EmailAccent } from './templates/layout';

export interface GenericTemplateFooterLink {
  label: string;
  href: string;
}

export interface GenericTemplateView {
  subject: string;
  preview: string;
  heading: string;
  paragraphs: string[];
  detailRows: DetailRow[];
  ctaLabel?: string;
  ctaHref?: string;
  code?: string;
  nameless?: boolean;
  /** Omitted to use the layout's default billing footer. */
  footer?: string;
  /**
   * Links appended after `footer`, each followed by a period. Hrefs must
   * already be validated http(s) URLs.
   */
  footerLinks?: GenericTemplateFooterLink[];
  /** Heading accent; defaults to the layout's neutral heading. */
  accent?: EmailAccent;
  /** Numbered steps after the call to action, with an optional closing note. */
  steps?: GenericTemplateSteps;
}

export interface GenericTemplateSteps {
  lead: string;
  items: string[];
  note?: string;
}

type GenericTemplateContext = Pick<
  TemplateContext,
  'brandDisplayName' | 'publicBaseUrl'
>;

export interface GenericTemplateDefinition<T> {
  schema: z.ZodType<T>;
  buildView(data: T, context: GenericTemplateContext): GenericTemplateView;
}

const authCodeSchema = z.strictObject({
  code: z.string().regex(/^[0-9]{6}$/),
  expiresInMinutes: z.number().int().positive(),
});

function authCodeDefinition(
  purpose: 'verification' | 'password reset',
): GenericTemplateDefinition<z.infer<typeof authCodeSchema>> {
  return {
    schema: authCodeSchema,
    buildView(data, context) {
      const brand = ellipsize(collapseHeaderText(context.brandDisplayName), 60);
      const subject = `${data.code} is your ${brand} ${purpose} code`;
      return {
        subject,
        preview: `Your code expires in ${data.expiresInMinutes} minutes.`,
        heading:
          purpose === 'verification'
            ? 'Verify your email'
            : 'Reset your password',
        paragraphs: [
          `Enter this code to ${purpose === 'verification' ? 'verify your email address' : 'reset your password'}. It expires in ${data.expiresInMinutes} minutes.`,
        ],
        detailRows: [],
        code: data.code,
        nameless: true,
        footer:
          'If you did not request this email, you can ignore it. Do not share this code with anyone.',
      };
    },
  };
}

function authNoticeDefinition(
  purpose: 'existing-account' | 'password-changed',
): GenericTemplateDefinition<Record<string, never>> {
  return {
    schema: z.strictObject({}),
    buildView(_data, context) {
      const brand = ellipsize(collapseHeaderText(context.brandDisplayName), 60);
      const existing = purpose === 'existing-account';
      const heading = existing
        ? `You already have a ${brand} account`
        : `Your ${brand} password was changed`;
      return {
        subject: heading,
        preview: heading,
        heading,
        paragraphs: [
          existing
            ? 'Someone tried to create an account with this email address. Sign in, or reset your password if you need help getting back in.'
            : 'Your password was changed and existing sessions were signed out.',
        ],
        detailRows: [],
        nameless: true,
        ctaLabel: 'Sign in',
        ctaHref: safeAppPathUrl(context.publicBaseUrl, '/login'),
        footer: existing
          ? 'If you did not try to create an account, you can ignore this email.'
          : 'If you did not make this change, reset your password now.',
        footerLinks: [
          {
            label: 'Reset password',
            href: safeAppPathUrl(context.publicBaseUrl, '/login?mode=forgot'),
          },
        ],
      };
    },
  };
}

const paymentMethodRemovedSchema = z.strictObject({
  cardBrand: z.string().nullable(),
  cardLast4: z
    .string()
    .regex(/^\d{4}$/)
    .nullable(),
});

const creditsExpiringSoonSchema = z.strictObject({
  creditsRemaining: z.number().positive().finite(),
  expiresAt: z.iso.datetime(),
});

const topUpReceiptSchema = z.strictObject({
  amountUsd: z.number().nonnegative().finite(),
  paymentIntentId: z.string().trim().min(1),
  owner: billingOwnerSchema,
  billingUrl: billingUrlSchema,
});

const topUpFailedSchema = z.strictObject({
  amountUsd: z.number().nonnegative().finite(),
  reason: z.string().max(MAX_REASON_LENGTH).nullable(),
  owner: billingOwnerSchema,
  billingUrl: billingUrlSchema,
});

const autoTopUpDisabledSchema = z.strictObject({
  reason: z.enum(['card_declined', 'no_saved_card']),
  paymentIntentId: z
    .string()
    .trim()
    .min(1)
    .max(MAX_EMAIL_IDENTIFIER_LENGTH)
    .nullable(),
  owner: billingOwnerSchema,
  billingUrl: billingUrlSchema,
});

/**
 * Live collaboration (CAN-10166, CAN-10741): someone invited the recipient's
 * email address to collaborate live on a worktree or Cowork entry on their
 * computer. `existingAccount` picks the email: an account gets a Join button
 * that opens the entry in the app; anything else (no account, or a lookup
 * that failed) gets the onboarding email with the download and the steps.
 * `shareId` is optional so a message published before it existed still
 * renders, as the onboarding email.
 */
const liveShareInviteSchema = z.strictObject({
  title: z.string().trim().min(1).max(256),
  ownerName: z.string().trim().min(1).max(256),
  /** Shown beside the owner's chosen name, so the sender is identifiable. */
  ownerEmail: z.string().trim().min(3).max(256),
  organizationName: z.string().trim().min(1).max(256).nullable(),
  /** The share's id, for the Join link (`/share/live/<shareId>`). */
  shareId: z.uuid().optional(),
  existingAccount: z.boolean(),
});

/**
 * The viewer's sidebar section, as the app names it
 * (`LIVE_COLLABORATION_SECTION_LABEL` in `@canopy/ui-app`; the live share
 * golden keeps the two the same).
 */
const LIVE_COLLABORATION_SECTION_LABEL = 'Collaborating with you';

/**
 * Someone shared an artifact with the recipient's team or organization. Four
 * fields only: the worker owns the settings path, as it owns `/login`.
 */
const sharedArtifactSharedSchema = z.strictObject({
  sharerName: z.string().trim().min(1).max(256),
  artifactTitle: z.string().trim().min(1).max(256),
  audienceName: z.string().trim().min(1).max(256),
  /** `/share/artifacts/<external id>`, lowercase hex as the web produces it. */
  sharePath: z.string().regex(/^\/share\/artifacts\/[0-9a-f-]{36}$/),
});

const externalAgentNoticeSchema = z.strictObject({
  clientName: z.string().trim().min(1).max(120),
  serverTitle: z.string().trim().min(1).max(120),
  pageUrl: z.url({ protocol: /^https?$/ }).max(MAX_EMAIL_URL_LENGTH),
});

const externalAgentOrganizationIncludedSchema = z.strictObject({
  organizationName: z.string().trim().min(1).max(120),
  memberName: z.string().trim().min(1).max(120),
  clientName: z.string().trim().min(1).max(120),
  serverTitle: z.string().trim().min(1).max(120),
  verified: z.boolean(),
  pageUrl: z.url({ protocol: /^https?$/ }).max(MAX_EMAIL_URL_LENGTH),
});

/**
 * Something an organization's owners and admins should know about its shared
 * connections: a scheduled run tried a write its automation wasn't allowed
 * (CAN-6252); a person who set up scheduled runs is no longer on a project,
 * or a connection needs a new sign-in (CAN-6253).
 */
const sharedConnectionNoticeName = z.string().trim().min(1).max(256);
const sharedConnectionNoticePageUrl = z
  .url({ protocol: /^https?$/ })
  .max(MAX_EMAIL_URL_LENGTH);
const sharedConnectionAdminNoticeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('scheduledWriteRefused'),
    organizationName: sharedConnectionNoticeName,
    connectionName: sharedConnectionNoticeName,
    projectName: sharedConnectionNoticeName,
    personName: sharedConnectionNoticeName,
    toolName: sharedConnectionNoticeName,
    pageUrl: sharedConnectionNoticePageUrl,
  }),
  z.strictObject({
    kind: z.literal('memberDeparted'),
    organizationName: sharedConnectionNoticeName,
    projectName: sharedConnectionNoticeName,
    personName: sharedConnectionNoticeName,
    pageUrl: sharedConnectionNoticePageUrl,
  }),
  z.strictObject({
    kind: z.literal('connectionNeedsSignIn'),
    organizationName: sharedConnectionNoticeName,
    connectionName: sharedConnectionNoticeName,
    pageUrl: sharedConnectionNoticePageUrl,
  }),
]);

/** A cloud workflow run that waits on its person or failed (CAN-6355). */
const cloudRunAttentionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('needs_input'),
    workflowName: z.string().trim().min(1).max(512),
    runUrl: z.url({ protocol: /^https?$/ }).max(MAX_EMAIL_URL_LENGTH),
  }),
  z.strictObject({
    kind: z.literal('blocked'),
    reason: z.enum(['sign_in', 'usage_limit', 'attention']),
    workflowName: z.string().trim().min(1).max(512),
    runUrl: z.url({ protocol: /^https?$/ }).max(MAX_EMAIL_URL_LENGTH),
  }),
  z.strictObject({
    kind: z.literal('failed'),
    workflowName: z.string().trim().min(1).max(512),
    runUrl: z.url({ protocol: /^https?$/ }).max(MAX_EMAIL_URL_LENGTH),
  }),
]);

/**
 * Kinds of shared item whose installers are emailed on update. Same string
 * values as `SHARED_ITEM_KINDS` in `@canopy/protocol`; the worker is
 * framework-free and keeps its own copy, pinned by a test.
 */
export const SHARED_ITEM_UPDATE_KINDS = [
  'skill',
  'pipeline',
  'automation',
  'collection',
  'agent',
  'workspace-template',
] as const;

type SharedItemUpdateKind = (typeof SHARED_ITEM_UPDATE_KINDS)[number];

/** User-facing type labels, following `docs/ux-writing.md`. */
export const SHARED_ITEM_KIND_LABELS: ReadonlyMap<
  SharedItemUpdateKind,
  string
> = new Map<SharedItemUpdateKind, string>([
  ['skill', 'skill'],
  ['pipeline', 'workflow'],
  ['automation', 'automation'],
  ['collection', 'collection'],
  ['agent', 'agent'],
  ['workspace-template', 'project template'],
]);

const MAX_SHARED_ITEM_URL_LENGTH = 2048;

/**
 * A same-origin app path: one leading slash, never `//` or `/\` (which the
 * URL parser resolves to another host), and no whitespace or control
 * characters (which the parser strips before resolving).
 */
// eslint-disable-next-line no-control-regex
const APP_PATH_PATTERN = /^\/(?![/\\])[^\s\u0000-\u001f\u007f]*$/;

const sharedItemUpdateSchema = z.strictObject({
  itemName: z.string().trim().min(1).max(256),
  itemKind: z.enum(SHARED_ITEM_UPDATE_KINDS),
  ownerName: z.string().trim().min(1).max(256),
  itemPath: z.string().max(MAX_SHARED_ITEM_URL_LENGTH).regex(APP_PATH_PATTERN),
  unsubscribeItemUrl: z
    .string()
    .max(MAX_SHARED_ITEM_URL_LENGTH)
    .refine((value) => safeHttpUrl(value) !== '', {
      message: 'Expected an http(s) URL',
    }),
  unsubscribeAllUrl: z
    .string()
    .max(MAX_SHARED_ITEM_URL_LENGTH)
    .refine((value) => safeHttpUrl(value) !== '', {
      message: 'Expected an http(s) URL',
    }),
});

type SharedItemUpdateData = z.infer<typeof sharedItemUpdateSchema>;

/**
 * Display-case a raw Stripe card brand. `card.brand` arrives lowercase
 * (`visa`, `mastercard`), and every other Canopy surface renders it through
 * `formatCardBrand` in `@canopy/ui-shared`. The worker cannot import that
 * browser/React package, so the same one-line rule is mirrored here rather
 * than pushing presentation into the publisher's opaque blob.
 */
function formatCardBrand(brand: string): string {
  return brand.length === 0
    ? brand
    : brand.charAt(0).toUpperCase() + brand.slice(1);
}

function safeHttpUrl(value: string): string {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? value : '';
  } catch {
    return '';
  }
}

function safeAppPathUrl(baseUrl: string, pathname: string): string {
  try {
    const url = new URL(pathname, baseUrl);
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? url.toString()
      : '';
  } catch {
    return '';
  }
}

const paymentMethodRemovedDefinition: GenericTemplateDefinition<
  z.infer<typeof paymentMethodRemovedSchema>
> = {
  schema: paymentMethodRemovedSchema,
  buildView(data, context) {
    const brandDisplayName = ellipsize(
      collapseHeaderText(context.brandDisplayName),
      60,
    );
    const cardBrand =
      data.cardBrand === null
        ? null
        : formatCardBrand(ellipsize(collapseHeaderText(data.cardBrand), 40));
    const paymentMethod =
      cardBrand && data.cardLast4
        ? `${cardBrand} ending in ${data.cardLast4}`
        : null;
    const heading = ellipsize(
      paymentMethod
        ? `Your ${paymentMethod} was removed from your ${brandDisplayName} account`
        : `A payment method was removed from your ${brandDisplayName} account`,
      120,
    );

    return {
      subject: heading,
      preview: heading,
      heading,
      paragraphs: [
        'If you made this change, no action is needed.',
        'If you don’t recognize this change, review your billing settings now.',
      ],
      detailRows: [
        ...(paymentMethod === null
          ? []
          : [{ label: 'Payment method', value: paymentMethod }]),
        { label: 'Status', value: 'Removed' },
      ],
      ctaLabel: 'Review billing',
      ctaHref: safeHttpUrl(context.publicBaseUrl),
      footer: `This security notice was sent because a payment method was removed from your ${brandDisplayName} account.`,
    };
  },
};

const creditsExpiringSoonDefinition: GenericTemplateDefinition<
  z.infer<typeof creditsExpiringSoonSchema>
> = {
  schema: creditsExpiringSoonSchema,
  buildView(data, context) {
    const credits = formatCredits(data.creditsRemaining);
    const expires = formatPeriodDate(data.expiresAt);
    const noun = data.creditsRemaining === 1 ? 'credit' : 'credits';
    const subject = `${credits} ${noun} ${noun === 'credit' ? 'expires' : 'expire'} on ${expires}`;

    return {
      subject,
      preview: `Use your ${credits} ${noun} before ${expires}.`,
      heading: 'Your purchased credits expire soon',
      paragraphs: [
        `You have ${credits} unused purchased ${noun} that ${noun === 'credit' ? 'expires' : 'expire'} on ${expires}.`,
        'Use them before they expire so they are not lost.',
      ],
      detailRows: [
        { label: 'Credits remaining', value: credits },
        { label: 'Expires', value: expires },
      ],
      ctaLabel: 'Use credits',
      ctaHref: safeAppPathUrl(context.publicBaseUrl, '/chat'),
      footer: `This notice was sent because purchased credits in your ${ellipsize(collapseHeaderText(context.brandDisplayName), 60)} account are about to expire.`,
    };
  },
};

const topUpReceiptDefinition: GenericTemplateDefinition<
  z.infer<typeof topUpReceiptSchema>
> = {
  schema: topUpReceiptSchema,
  buildView(data, context) {
    const amount = formatUsd(data.amountUsd);
    const owner = billingOwnerCopy(data.owner, context.brandDisplayName);
    const detailRows: DetailRow[] = [
      { label: 'Account', value: owner.accountLabel },
      { label: 'Amount', value: amount },
      { label: 'Receipt reference', value: data.paymentIntentId },
    ];
    const ctaHref = billingCtaHref(data.billingUrl, context.publicBaseUrl);

    if (owner.kind === 'personal') {
      return {
        subject: `Your ${ellipsize(collapseHeaderText(context.brandDisplayName), 60)} AI Credits are ready`,
        preview: 'Your AI Credits are ready',
        heading: 'AI Credits added',
        paragraphs: [
          `We received your ${amount} payment and added the purchased AI Credits to your personal balance.`,
        ],
        detailRows,
        ctaLabel: 'View AI Credits',
        ctaHref,
        accent: 'success',
      };
    }

    const subject = owner.named
      ? `${owner.name} AI Credits are ready`
      : `${owner.sentencePossessive} AI Credits are ready`;
    return {
      subject,
      preview: `AI Credits added to ${owner.possessive} shared pool`,
      heading: `AI Credits added for ${owner.name}`,
      paragraphs: [
        `We received a ${amount} payment and added the purchased AI Credits to ${owner.possessive} shared pool.`,
      ],
      detailRows,
      ctaLabel: 'View AI Credits',
      ctaHref,
      footer: owner.footer,
      accent: 'success',
    };
  },
};

const autoTopUpReceiptDefinition: GenericTemplateDefinition<
  z.infer<typeof topUpReceiptSchema>
> = {
  schema: topUpReceiptSchema,
  buildView(data, context) {
    const amount = formatUsd(data.amountUsd);
    const owner = billingOwnerCopy(data.owner, context.brandDisplayName);
    const detailRows: DetailRow[] = [
      { label: 'Account', value: owner.accountLabel },
      { label: 'Amount', value: amount },
      { label: 'Receipt reference', value: data.paymentIntentId },
    ];
    const ctaHref = billingCtaHref(data.billingUrl, context.publicBaseUrl);

    if (owner.kind === 'personal') {
      return {
        subject: `Your ${ellipsize(collapseHeaderText(context.brandDisplayName), 60)} AI Credits were topped up`,
        preview: 'Auto top up completed',
        heading: 'Auto top up completed',
        paragraphs: [
          `Your personal AI credit balance dropped below your auto top up threshold, so we charged ${amount} to your payment method and added the credits to your balance.`,
        ],
        detailRows,
        ctaLabel: 'Manage auto top up',
        ctaHref,
        accent: 'success',
      };
    }

    const subject = owner.named
      ? `${owner.name} AI Credits were topped up`
      : `${owner.sentencePossessive} AI Credits were topped up`;
    const heading = `Auto top up completed for ${owner.name}`;
    return {
      subject,
      preview: heading,
      heading,
      paragraphs: [
        `${owner.sentencePossessive} shared AI credit balance dropped below its auto top up threshold, so we charged ${amount} to the organization’s payment method and added the credits to its shared pool. This can happen from anyone’s usage in ${owner.name}, not just yours.`,
      ],
      detailRows,
      ctaLabel: 'Manage auto top up',
      ctaHref,
      footer: owner.footer,
      accent: 'success',
    };
  },
};

const topUpFailedDefinition: GenericTemplateDefinition<
  z.infer<typeof topUpFailedSchema>
> = {
  schema: topUpFailedSchema,
  buildView(data, context) {
    const amount = formatUsd(data.amountUsd);
    const owner = billingOwnerCopy(data.owner, context.brandDisplayName);
    const detailRows: DetailRow[] = [
      { label: 'Account', value: owner.accountLabel },
      { label: 'Amount', value: amount },
    ];
    // Raw provider reasons never render; only the safe mapped phrase does, and
    // a null reason is omitted rather than asserting a cause.
    if (data.reason !== null) {
      detailRows.push({
        label: 'Reason',
        value: mapFailureReason(data.reason),
      });
    }
    const ctaHref = billingCtaHref(data.billingUrl, context.publicBaseUrl);

    if (owner.kind === 'personal') {
      return {
        subject: `Your ${ellipsize(collapseHeaderText(context.brandDisplayName), 60)} AI credit purchase failed`,
        preview: 'We couldn’t add AI Credits',
        heading: 'We couldn’t add AI Credits',
        paragraphs: [
          `We couldn’t complete your ${amount} AI credit purchase. No credits were added to your personal balance.`,
        ],
        detailRows,
        ctaLabel: 'Review billing and try again',
        ctaHref,
        accent: 'error',
      };
    }

    const heading = `We couldn’t add AI Credits for ${owner.name}`;
    return {
      subject: `${owner.sentencePossessive} AI credit purchase failed`,
      preview: heading,
      heading,
      paragraphs: [
        `We couldn’t complete the ${amount} AI credit purchase for ${owner.name}. No credits were added to its shared pool.`,
      ],
      detailRows,
      ctaLabel: 'Review billing and try again',
      ctaHref,
      footer: owner.footer,
      accent: 'error',
    };
  },
};

const autoTopUpDisabledDefinition: GenericTemplateDefinition<
  z.infer<typeof autoTopUpDisabledSchema>
> = {
  schema: autoTopUpDisabledSchema,
  buildView(data, context) {
    const owner = billingOwnerCopy(data.owner, context.brandDisplayName);
    const reason =
      data.reason === 'card_declined'
        ? 'Card declined'
        : 'No saved payment method';
    const reasonParagraph =
      owner.kind === 'personal'
        ? data.reason === 'card_declined'
          ? 'We couldn’t complete your automatic top up because your card was declined.'
          : 'We couldn’t complete your automatic top up because there is no saved payment method.'
        : data.reason === 'card_declined'
          ? `We couldn’t complete the automatic top up for ${owner.name} because its card was declined.`
          : `We couldn’t complete the automatic top up for ${owner.name} because there is no saved payment method.`;
    const subject =
      owner.kind === 'personal'
        ? 'Auto top up is disabled for your personal account'
        : `Auto top up is disabled for ${owner.name}`;

    return {
      subject,
      preview: subject,
      heading: 'Auto top up is disabled',
      paragraphs: [
        reasonParagraph,
        'Update or add a payment method in billing settings, then turn auto top up back on.',
      ],
      detailRows: [
        { label: 'Account', value: owner.accountLabel },
        { label: 'Reason', value: reason },
      ],
      ctaLabel: 'Update payment method and manage auto top up',
      ctaHref: billingCtaHref(data.billingUrl, context.publicBaseUrl),
      ...(owner.kind === 'organization' ? { footer: owner.footer } : {}),
      accent: 'error',
    };
  },
};

/**
 * Someone invited this email address to collaborate live on their work. The
 * owner chooses their name and the entry's title, so the subject and
 * heading always carry the owner's account email beside the name.
 */
const liveShareInviteDefinition: GenericTemplateDefinition<
  z.infer<typeof liveShareInviteSchema>
> = {
  schema: liveShareInviteSchema,
  buildView(data, context) {
    const brand = ellipsize(collapseHeaderText(context.brandDisplayName), 60);
    const title = ellipsize(collapseHeaderText(data.title), 80);
    const owner = ellipsize(collapseHeaderText(data.ownerName), 80);
    const ownerEmail = ellipsize(collapseHeaderText(data.ownerEmail), 120);
    const heading = `${owner} (${ownerEmail}) invited you to collaborate live on ${title}`;
    const explanation =
      "You'll see their work as it happens and can message them.";
    const detailRows: DetailRow[] =
      data.organizationName === null
        ? []
        : [
            {
              label: 'Organization',
              value: ellipsize(collapseHeaderText(data.organizationName), 80),
            },
          ];
    const footer = `You're getting this because ${owner} invited this email address to collaborate live.`;
    if (data.existingAccount && data.shareId !== undefined) {
      return {
        subject: heading,
        preview: explanation,
        heading,
        paragraphs: [
          explanation,
          `Join opens it in the ${brand} app, under ${LIVE_COLLABORATION_SECTION_LABEL}.`,
        ],
        detailRows,
        ctaLabel: 'Join',
        ctaHref: safeAppPathUrl(
          context.publicBaseUrl,
          `/share/live/${data.shareId}`,
        ),
        footer,
      };
    }
    return {
      subject: heading,
      preview: explanation,
      heading,
      paragraphs: [
        explanation,
        `${brand} is a desktop app for working with AI agents. Live collaboration opens someone's chats and files from their computer in your app, so you can follow along and message them.`,
      ],
      detailRows,
      ctaLabel: `Download ${brand}`,
      ctaHref: safeAppPathUrl(context.publicBaseUrl, '/download'),
      steps: {
        lead: 'Then:',
        items: [
          `Install ${brand}.`,
          'Log in with this email address.',
          `Find “${title}” under ${LIVE_COLLABORATION_SECTION_LABEL}.`,
        ],
        note: 'The invitation waits for you after you sign up.',
      },
      footer,
    };
  },
};

/** An artifact was shared with a team or organization the recipient is in. */
const sharedArtifactSharedDefinition: GenericTemplateDefinition<
  z.infer<typeof sharedArtifactSharedSchema>
> = {
  schema: sharedArtifactSharedSchema,
  buildView(data, context) {
    const sharer = ellipsize(collapseHeaderText(data.sharerName), 80);
    const title = ellipsize(collapseHeaderText(data.artifactTitle), 120);
    const audience = ellipsize(collapseHeaderText(data.audienceName), 80);
    return {
      subject: `${sharer} shared ${title} with ${audience}`,
      preview: `Everyone in ${audience} can open ${title} now.`,
      heading: `${sharer} shared an artifact with ${audience}`,
      paragraphs: [`Everyone in ${audience} can open ${title} now.`],
      detailRows: [],
      ctaLabel: 'Open artifact',
      ctaHref: safeAppPathUrl(context.publicBaseUrl, data.sharePath),
      footer: `You're getting this because you're in ${audience}.`,
      footerLinks: [
        {
          label: 'Turn off these emails',
          href: safeAppPathUrl(context.publicBaseUrl, '/account/notifications'),
        },
      ],
    };
  },
};

const externalAgentConnectedDefinition: GenericTemplateDefinition<
  z.infer<typeof externalAgentNoticeSchema>
> = {
  schema: externalAgentNoticeSchema,
  buildView(data, context) {
    const brandDisplayName = ellipsize(
      collapseHeaderText(context.brandDisplayName),
      60,
    );
    const clientName = ellipsize(collapseHeaderText(data.clientName), 80);
    const serverTitle = ellipsize(collapseHeaderText(data.serverTitle), 60);
    const subject = ellipsize(
      `${clientName} connected to your ${brandDisplayName} account`,
      120,
    );

    return {
      subject,
      preview: `Review the access ${clientName} has to your ${brandDisplayName} account.`,
      heading: ellipsize(`${clientName} is connected`, 120),
      paragraphs: [
        `${clientName} can now use ${serverTitle} with the access you approved.`,
        `Review the access it has to your ${brandDisplayName} account.`,
      ],
      detailRows: [
        { label: 'Agent', value: clientName },
        { label: 'Server', value: serverTitle },
      ],
      ctaLabel: 'Review access',
      ctaHref: safeHttpUrl(data.pageUrl),
      footer: `This security notice was sent because you connected an external agent to your ${brandDisplayName} account.`,
    };
  },
};

const externalAgentAccessWidenedDefinition: GenericTemplateDefinition<
  z.infer<typeof externalAgentNoticeSchema>
> = {
  schema: externalAgentNoticeSchema,
  buildView(data, context) {
    const brandDisplayName = ellipsize(
      collapseHeaderText(context.brandDisplayName),
      60,
    );
    const clientName = ellipsize(collapseHeaderText(data.clientName), 80);
    const serverTitle = ellipsize(collapseHeaderText(data.serverTitle), 60);
    const subject = ellipsize(
      `${clientName} has more access to your ${brandDisplayName} account`,
      120,
    );

    return {
      subject,
      preview: `Review the access ${clientName} has to your ${brandDisplayName} account.`,
      heading: ellipsize(`${clientName} access was expanded`, 120),
      paragraphs: [
        `You gave ${clientName} broader access to ${serverTitle}.`,
        'If you didn’t make this change, review its access or disconnect the agent.',
      ],
      detailRows: [
        { label: 'Agent', value: clientName },
        { label: 'Server', value: serverTitle },
      ],
      ctaLabel: 'Review access',
      ctaHref: safeHttpUrl(data.pageUrl),
      footer: `This security notice was sent because an external agent’s access to your ${brandDisplayName} account changed.`,
    };
  },
};

const externalAgentOrganizationIncludedDefinition: GenericTemplateDefinition<
  z.infer<typeof externalAgentOrganizationIncludedSchema>
> = {
  schema: externalAgentOrganizationIncludedSchema,
  buildView(data, context) {
    const brandDisplayName = ellipsize(
      collapseHeaderText(context.brandDisplayName),
      60,
    );
    const organizationName = ellipsize(
      collapseHeaderText(data.organizationName),
      80,
    );
    const memberName = ellipsize(collapseHeaderText(data.memberName), 80);
    const clientName = ellipsize(collapseHeaderText(data.clientName), 80);
    const serverTitle = ellipsize(collapseHeaderText(data.serverTitle), 60);
    const subject = ellipsize(
      `${memberName} connected ${clientName} to ${organizationName} through ${serverTitle}`,
      120,
    );

    return {
      subject,
      preview: `Review ${clientName}'s access to ${organizationName} in ${brandDisplayName}.`,
      heading: ellipsize(
        `${clientName} is connected to ${organizationName}`,
        120,
      ),
      paragraphs: [
        `${memberName} connected ${clientName} to ${organizationName} through ${serverTitle}.`,
        ...(data.verified ? [] : [`${clientName} is unverified.`]),
        `Review or remove ${clientName}'s access to ${organizationName} in the organization's settings on ${brandDisplayName}.`,
      ],
      detailRows: [
        { label: 'Organization', value: organizationName },
        { label: 'Member', value: memberName },
        { label: 'Agent', value: clientName },
        { label: 'Server', value: serverTitle },
        {
          label: 'Verification',
          value: data.verified ? 'Verified' : 'Unverified',
        },
      ],
      ctaLabel: 'Review agents',
      ctaHref: safeHttpUrl(data.pageUrl),
      footer: `This notice was sent because you're an owner of ${organizationName} on ${brandDisplayName}.`,
    };
  },
};

const sharedConnectionAdminNoticeDefinition: GenericTemplateDefinition<
  z.infer<typeof sharedConnectionAdminNoticeSchema>
> = {
  schema: sharedConnectionAdminNoticeSchema,
  buildView(data, context) {
    const brandDisplayName = ellipsize(
      collapseHeaderText(context.brandDisplayName),
      60,
    );
    const organizationName = ellipsize(
      collapseHeaderText(data.organizationName),
      80,
    );
    const footer = `This notice was sent because you're an owner or admin of ${organizationName} on ${brandDisplayName}.`;
    const ctaHref = safeHttpUrl(data.pageUrl);
    if (data.kind === 'memberDeparted') {
      const projectName = ellipsize(collapseHeaderText(data.projectName), 80);
      const personName = ellipsize(collapseHeaderText(data.personName), 80);
      return {
        subject: ellipsize(
          `${personName}’s scheduled runs in ${projectName} can’t use its shared connections`,
          120,
        ),
        preview: `${personName} is no longer on ${projectName}, so their scheduled runs were refused.`,
        heading: ellipsize(`${personName} is no longer on ${projectName}`, 120),
        paragraphs: [
          `A scheduled run that ${personName} set up in ${projectName} asked to use the project’s shared connections, but ${personName} is no longer on the project, so ${brandDisplayName} refused it. Their runs keep failing on the project’s shared connections until they’re added back.`,
          `If the work should go on, add ${personName} back to the project, or ask someone on it to set the run up again. Otherwise there’s nothing to do.`,
        ],
        detailRows: [
          { label: 'Organization', value: organizationName },
          { label: 'Project', value: projectName },
          { label: 'Set up by', value: personName },
        ],
        ctaLabel: 'View connection use',
        ctaHref,
        footer,
      };
    }
    const connectionName = ellipsize(
      collapseHeaderText(data.connectionName),
      80,
    );
    if (data.kind === 'connectionNeedsSignIn')
      return {
        subject: ellipsize(
          `Reconnect ${connectionName} for ${organizationName}`,
          120,
        ),
        preview: `${connectionName} needs a new sign-in before its projects can use it again.`,
        heading: ellipsize(`${connectionName} needs a new sign-in`, 120),
        paragraphs: [
          `${connectionName}, the organization’s shared connection, needs a new sign-in. Until an owner or admin reconnects it, chats and scheduled runs in its projects can’t use it.`,
          `Reconnect it from the organization’s Integrations page on ${brandDisplayName}.`,
        ],
        detailRows: [
          { label: 'Organization', value: organizationName },
          { label: 'Connection', value: connectionName },
        ],
        ctaLabel: 'Reconnect',
        ctaHref,
        footer,
      };
    const projectName = ellipsize(collapseHeaderText(data.projectName), 80);
    const personName = ellipsize(collapseHeaderText(data.personName), 80);
    const toolName = ellipsize(collapseHeaderText(data.toolName), 80);
    return {
      subject: ellipsize(
        `A scheduled run in ${projectName} was stopped from changing ${connectionName}`,
        120,
      ),
      preview: `${personName}'s scheduled run tried ${toolName}, which it wasn't allowed to.`,
      heading: ellipsize(`A scheduled run was stopped in ${projectName}`, 120),
      paragraphs: [
        `A scheduled run that ${personName} set up in ${projectName} tried ${toolName} on ${connectionName}, the organization's shared connection. Its workflow wasn't allowed to make that change, so ${brandDisplayName} refused it.`,
        `If the run should make this change, ${personName} can add ${toolName} to the workflow's allowed write actions. Otherwise there's nothing to do.`,
      ],
      detailRows: [
        { label: 'Organization', value: organizationName },
        { label: 'Project', value: projectName },
        { label: 'Connection', value: connectionName },
        { label: 'Action', value: toolName },
        { label: 'Set up by', value: personName },
      ],
      ctaLabel: 'View connection use',
      ctaHref,
      footer,
    };
  },
};

const BLOCKED_CLOUD_RUN_COPY = {
  sign_in: {
    heading: 'needs you to sign in',
    paragraph:
      'A model provider asked to sign in again before the run can go on.',
  },
  usage_limit: {
    heading: 'hit a usage limit',
    paragraph: 'A model provider’s usage limit stopped the run.',
  },
  attention: {
    heading: 'needs your attention',
    paragraph: 'The run stopped and can’t go on by itself.',
  },
} as const;

const cloudRunAttentionDefinition: GenericTemplateDefinition<
  z.infer<typeof cloudRunAttentionSchema>
> = {
  schema: cloudRunAttentionSchema,
  buildView(data, context) {
    const brandDisplayName = ellipsize(
      collapseHeaderText(context.brandDisplayName),
      60,
    );
    const workflowName = ellipsize(collapseHeaderText(data.workflowName), 80);
    const { heading, paragraph, ctaLabel, accent } =
      data.kind === 'needs_input'
        ? {
            heading: 'needs your input',
            paragraph: 'The run is paused until you answer.',
            ctaLabel: 'Review input',
            accent: 'default' as const,
          }
        : data.kind === 'blocked'
          ? {
              ...BLOCKED_CLOUD_RUN_COPY[data.reason],
              ctaLabel: 'Open run',
              accent: 'default' as const,
            }
          : {
              heading: 'failed',
              paragraph: 'Open the run to see what went wrong and retry it.',
              ctaLabel: 'Open run',
              accent: 'error' as const,
            };
    const title = ellipsize(`${workflowName} ${heading}`, 120);
    return {
      subject: title,
      preview: paragraph,
      heading: title,
      paragraphs: [paragraph],
      detailRows: [{ label: 'Workflow', value: workflowName }],
      ctaLabel,
      ctaHref: safeHttpUrl(data.runUrl),
      footer: `This notice was sent because you started or own this cloud workflow run on ${brandDisplayName}.`,
      accent,
    };
  },
};

interface SharedItemUpdateParts {
  name: string;
  owner: string;
  kind: string;
  ctaHref?: string;
  code?: string;
  nameless?: boolean;
  footer: string;
  footerLinks: GenericTemplateFooterLink[];
}

/** Sanitized strings and links shared by both item-update emails. */
function sharedItemUpdateParts(
  data: SharedItemUpdateData,
  context: GenericTemplateContext,
): SharedItemUpdateParts {
  const name = ellipsize(collapseHeaderText(data.itemName), 100);
  return {
    name,
    owner: ellipsize(collapseHeaderText(data.ownerName), 80),
    kind: SHARED_ITEM_KIND_LABELS.get(data.itemKind) ?? data.itemKind,
    ctaHref: safeAppPathUrl(context.publicBaseUrl, data.itemPath),
    footer: `You're getting this because you installed ${name}.`,
    footerLinks: [
      {
        label: 'Stop emails about this item',
        href: safeHttpUrl(data.unsubscribeItemUrl),
      },
      {
        label: 'Stop all update emails',
        href: safeHttpUrl(data.unsubscribeAllUrl),
      },
    ],
  };
}

/**
 * Action required: the installer's automation keeps running its current
 * version until they review and switch. Copy never claims their copy changed.
 */
const sharedAutomationUpdateAvailableDefinition: GenericTemplateDefinition<SharedItemUpdateData> =
  {
    schema: sharedItemUpdateSchema,
    buildView(data, context) {
      const { name, owner, ctaHref, footer, footerLinks } =
        sharedItemUpdateParts(data, context);
      const heading = `There's a new version of ${name}`;
      return {
        subject: `Good news, your ${name} workflow has an update`,
        preview: heading,
        heading,
        paragraphs: [
          `${owner} just made some improvements to the ${name} workflow. Take a look and switch to the new version whenever you're ready. Until then, your current version keeps running just like it does now.`,
        ],
        detailRows: [],
        ctaLabel: 'Check out the update',
        ctaHref,
        footer,
        footerLinks,
      };
    },
  };

/** FYI: every other installable kind links to the item's latest version. */
const sharedItemUpdatedDefinition: GenericTemplateDefinition<SharedItemUpdateData> =
  {
    schema: sharedItemUpdateSchema,
    buildView(data, context) {
      const { name, owner, kind, ctaHref, footer, footerLinks } =
        sharedItemUpdateParts(data, context);
      const heading = `${name} just got better`;
      return {
        subject: `Good news, your ${name} ${kind} just got an update`,
        preview: heading,
        heading,
        paragraphs: [
          `${owner} just shipped a new version of the ${name} ${kind}. Grab the latest to start using what's new.`,
        ],
        detailRows: [],
        ctaLabel: 'Get the update',
        ctaHref,
        footer,
        footerLinks,
      };
    },
  };

const organizationTranscriptExportSchema = z.strictObject({
  organizationName: z.string().trim().min(1).max(256),
  sessionCount: z.number().int().min(0),
  /** Display date the export stays available until, for the ready email. */
  availableUntil: z.string().trim().min(1).max(64).nullable(),
  /** The organization Transcripts page, never the file. */
  transcriptsPath: z
    .string()
    .regex(/^\/organization\/[0-9a-f-]{36}\/transcripts\/exports$/),
});

type OrganizationTranscriptExportData = z.infer<
  typeof organizationTranscriptExportSchema
>;

function sessionsLabel(count: number): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? 'session' : 'sessions'}`;
}

/** An owner's organization transcript export finished. Links to the page, never the file. */
const organizationTranscriptExportReadyDefinition: GenericTemplateDefinition<OrganizationTranscriptExportData> =
  {
    schema: organizationTranscriptExportSchema,
    buildView(data, context) {
      const org = ellipsize(collapseHeaderText(data.organizationName), 120);
      const until =
        data.availableUntil === null
          ? ''
          : ` It's available until ${collapseHeaderText(data.availableUntil)}.`;
      return {
        subject: 'Your transcript export is ready',
        preview: `Your export from ${org} is ready.`,
        heading: 'Your transcript export is ready',
        paragraphs: [
          `Your export of ${sessionsLabel(data.sessionCount)} from ${org} is ready. Download it from the Transcripts page in your organization settings.${until}`,
        ],
        detailRows: [],
        ctaLabel: 'Open transcripts',
        ctaHref: safeAppPathUrl(context.publicBaseUrl, data.transcriptsPath),
      };
    },
  };

/** An owner's organization transcript export didn't finish after its retries. */
const organizationTranscriptExportFailedDefinition: GenericTemplateDefinition<OrganizationTranscriptExportData> =
  {
    schema: organizationTranscriptExportSchema,
    buildView(data, context) {
      const org = ellipsize(collapseHeaderText(data.organizationName), 120);
      return {
        subject: "Your transcript export didn't finish",
        preview: `Your export from ${org} didn't finish.`,
        heading: "Your transcript export didn't finish",
        paragraphs: [
          `Your export from ${org} didn't finish. Try again from the Transcripts page in your organization settings.`,
        ],
        detailRows: [],
        ctaLabel: 'Open transcripts',
        ctaHref: safeAppPathUrl(context.publicBaseUrl, data.transcriptsPath),
      };
    },
  };

/**
 * A definition with its data type erased: parsing and view building are closed
 * over, so the registry can hold keys with unrelated `templateData` shapes.
 */
interface ResolvedGenericTemplate {
  resolve(
    payload: GenericTemplatePayload,
    context: GenericTemplateContext,
  ): GenericTemplateView;
}

function defineGenericTemplate<T>(
  definition: GenericTemplateDefinition<T>,
): ResolvedGenericTemplate {
  return {
    resolve: (payload, context) =>
      definition.buildView(parseTemplateData(definition, payload), context),
  };
}

/**
 * Worker-owned allowlist for open generic-template keys. Adding an email
 * template is a worker-only change: add an entry here plus its definition. No
 * Avro regeneration and no infrastructure change is involved.
 *
 * A `Map` rather than an object literal so a `templateKey` that happens to name
 * an `Object.prototype` member (`constructor`, `toString`) misses cleanly
 * instead of resolving to an inherited value.
 */
export const GENERIC_TEMPLATE_DEFINITIONS: ReadonlyMap<
  string,
  ResolvedGenericTemplate
> = new Map([
  [
    'email-verification-code',
    defineGenericTemplate(authCodeDefinition('verification')),
  ],
  [
    'password-reset-code',
    defineGenericTemplate(authCodeDefinition('password reset')),
  ],
  [
    'sign-up-existing-account',
    defineGenericTemplate(authNoticeDefinition('existing-account')),
  ],
  [
    'password-changed',
    defineGenericTemplate(authNoticeDefinition('password-changed')),
  ],
  [
    'payment-method-removed',
    defineGenericTemplate(paymentMethodRemovedDefinition),
  ],
  [
    'credits-expiring-soon',
    defineGenericTemplate(creditsExpiringSoonDefinition),
  ],
  // The AI credit top-up keys reuse their closed launch-branch names on purpose:
  // generic keys live in their own namespace, and legacy closed-branch events
  // still render through the unchanged `templates/*top-up*.tsx`.
  ['top-up-receipt', defineGenericTemplate(topUpReceiptDefinition)],
  ['auto-top-up-receipt', defineGenericTemplate(autoTopUpReceiptDefinition)],
  ['top-up-failed', defineGenericTemplate(topUpFailedDefinition)],
  ['auto-top-up-disabled', defineGenericTemplate(autoTopUpDisabledDefinition)],
  [
    'shared-artifact-shared',
    defineGenericTemplate(sharedArtifactSharedDefinition),
  ],
  ['live-share-invite', defineGenericTemplate(liveShareInviteDefinition)],
  [
    'external-agent-connected',
    defineGenericTemplate(externalAgentConnectedDefinition),
  ],
  [
    'external-agent-access-widened',
    defineGenericTemplate(externalAgentAccessWidenedDefinition),
  ],
  [
    'external-agent-organization-included',
    defineGenericTemplate(externalAgentOrganizationIncludedDefinition),
  ],
  [
    'shared-connection-admin-notice',
    defineGenericTemplate(sharedConnectionAdminNoticeDefinition),
  ],
  [
    'shared-automation-update-available',
    defineGenericTemplate(sharedAutomationUpdateAvailableDefinition),
  ],
  ['shared-item-updated', defineGenericTemplate(sharedItemUpdatedDefinition)],
  ['cloud-run-attention', defineGenericTemplate(cloudRunAttentionDefinition)],
  [
    'organization-transcript-export-ready',
    defineGenericTemplate(organizationTranscriptExportReadyDefinition),
  ],
  [
    'organization-transcript-export-failed',
    defineGenericTemplate(organizationTranscriptExportFailedDefinition),
  ],
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTemplateData<T>(
  definition: GenericTemplateDefinition<T>,
  payload: GenericTemplatePayload,
): T {
  let data: unknown;
  try {
    data = JSON.parse(payload.templateDataJson);
  } catch {
    throw new PermanentEmailError('unparseable-json', payload.templateKey);
  }
  if (!isPlainObject(data)) {
    throw new PermanentEmailError('non-object-json', payload.templateKey);
  }
  const parsed = definition.schema.safeParse(data);
  if (!parsed.success) {
    throw new PermanentEmailError(
      'invalid-template-data',
      payload.templateKey,
      parsed.error.issues.map((issue) => issue.path.join('.') || '<root>'),
    );
  }
  return parsed.data;
}

export function resolveGenericTemplateView(
  payload: GenericTemplatePayload,
  context: GenericTemplateContext,
): GenericTemplateView {
  if (RETIRED_GENERIC_TEMPLATE_KEYS.has(payload.templateKey)) {
    throw new PermanentEmailError('retired-template', payload.templateKey);
  }
  const definition = GENERIC_TEMPLATE_DEFINITIONS.get(payload.templateKey);
  if (definition === undefined) {
    throw new PermanentEmailError('unknown-template-key', payload.templateKey);
  }
  return definition.resolve(payload, context);
}
