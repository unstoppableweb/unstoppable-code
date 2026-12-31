import { z } from 'zod';

export const EMAIL_EVENT_TYPE = 'EMAIL_SEND_REQUESTED' as const;
export const EMAIL_SCHEMA_VERSION = 1 as const;
export const EMAIL_PRODUCER = 'CANOPY_WEB' as const;
export const EMAIL_BRAND = 'UNSTOPPABLE_CODE' as const;

export const MAX_RECIPIENTS_PER_EVENT = 50 as const;
export const MAX_RECIPIENT_NAME_LENGTH = 200 as const;
export const MAX_REASON_LENGTH = 1000 as const;
export const MAX_EMAIL_IDENTIFIER_LENGTH = 200 as const;
export const MAX_EMAIL_URL_LENGTH = 2048 as const;
export const MAX_EMAIL_BODY_SECTION_LENGTH = 20_000 as const;
export const MAX_TEMPLATE_DATA_JSON_LENGTH = 20_000 as const;

export const LAUNCH_EMAIL_TEMPLATES = [
  'renewal-receipt',
  'top-up-receipt',
  'auto-top-up-receipt',
  'payment-failed',
  'top-up-failed',
  'work-digest',
  'invite',
  'generic-template',
] as const;

export type LaunchEmailTemplate = (typeof LAUNCH_EMAIL_TEMPLATES)[number];

export function isLaunchEmailTemplate(
  value: unknown,
): value is LaunchEmailTemplate {
  return (
    typeof value === 'string' &&
    LAUNCH_EMAIL_TEMPLATES.some((template) => template === value)
  );
}

export type EmailPayloadOf<Template extends LaunchEmailTemplate, Data> = {
  template: Template;
} & Data;

export function payloadRecordName(template: LaunchEmailTemplate): string {
  const pascal = template
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return `${pascal}Payload`;
}

export const RecipientSchema = z
  .object({
    email: z.email(),
    name: z.string().max(MAX_RECIPIENT_NAME_LENGTH).nullable(),
  })
  .refine(
    (recipient) =>
      recipient.name === null ||
      (recipient.name.length > 0 && recipient.name === recipient.name.trim()),
    { path: ['name'], error: 'name must be trimmed and non-empty, or null' },
  );

export type Recipient = z.infer<typeof RecipientSchema>;

export const RenewalReceiptPayloadSchema = z.object({
  template: z.literal('renewal-receipt'),
  subscriptionId: z.string().min(1),
  productKey: z.string().min(1).nullable(),
  amountUsd: z.number().finite().nonnegative(),
  periodStart: z.iso.datetime().nullable(),
  periodEnd: z.iso.datetime().nullable(),
  paymentIntentId: z.string().min(1).nullable(),
});

export const TopUpReceiptPayloadSchema = z.object({
  template: z.literal('top-up-receipt'),
  amountUsd: z.number().finite().nonnegative(),
  paymentIntentId: z.string().min(1),
});

export const AutoTopUpReceiptPayloadSchema = z.object({
  template: z.literal('auto-top-up-receipt'),
  amountUsd: z.number().finite().nonnegative(),
  paymentIntentId: z.string().min(1),
});

export const PaymentFailedPayloadSchema = z.object({
  template: z.literal('payment-failed'),
  subscriptionId: z.string().min(1),
  productKey: z.string().min(1).nullable(),
  periodStart: z.iso.datetime(),
  attempt: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  nextRetryAt: z.iso.datetime(),
  reason: z.string().max(MAX_REASON_LENGTH),
});

export const TopUpFailedPayloadSchema = z.object({
  template: z.literal('top-up-failed'),
  amountUsd: z.number().finite().nonnegative(),
  paymentIntentId: z.string().min(1),
  reason: z.string().max(MAX_REASON_LENGTH).nullable(),
});

export const WorkDigestPayloadSchema = z.object({
  template: z.literal('work-digest'),
  digestId: z.string().min(1),
  subjectType: z.string().min(1),
  cadence: z.string().min(1),
  subjectName: z.string().max(MAX_RECIPIENT_NAME_LENGTH).nullable(),
  periodStart: z.iso.datetime(),
  periodEnd: z.iso.datetime(),
  headline: z.string().max(MAX_REASON_LENGTH),
  executiveSummaryMarkdown: z
    .string()
    .min(1)
    .max(MAX_EMAIL_BODY_SECTION_LENGTH),
  viewUrl: z.string().min(1),
  unsubscribeUrl: z.string().min(1),
  turnCount: z.number().finite().nonnegative(),
  worktreeCount: z.number().finite().nonnegative(),
  pullRequestsMerged: z.number().finite().nonnegative(),
  planCount: z.number().finite().nonnegative(),
  contributorCount: z.number().finite().nonnegative(),
  variant: z.string().min(1),
  totalCostUsd: z.number().finite().nonnegative().nullable(),
  previousTotalCostUsd: z.number().finite().nonnegative().nullable(),
  previousPullRequestsMerged: z.number().finite().nonnegative().nullable(),
  previousPlanCount: z.number().finite().nonnegative().nullable(),
  previousWorktreeCount: z.number().finite().nonnegative().nullable(),
});

export const InvitePayloadSchema = z.object({
  template: z.literal('invite'),
  kind: z.string().min(1).max(MAX_EMAIL_IDENTIFIER_LENGTH),
  inviteCode: z.string().min(1).max(MAX_EMAIL_IDENTIFIER_LENGTH),
  inviteUrl: z.url({ protocol: /^https?$/ }).max(MAX_EMAIL_URL_LENGTH),
  senderName: z.string().max(MAX_RECIPIENT_NAME_LENGTH).nullable(),
  organizationName: z.string().max(MAX_RECIPIENT_NAME_LENGTH).nullable(),
  groupName: z.string().max(MAX_RECIPIENT_NAME_LENGTH).nullable(),
  role: z.string().min(1).max(MAX_EMAIL_IDENTIFIER_LENGTH).nullable(),
  planName: z.string().max(MAX_RECIPIENT_NAME_LENGTH).nullable(),
  personalMessage: z.string().max(MAX_REASON_LENGTH).nullable(),
  expiresAt: z.iso.datetime().nullable(),
});

export const GenericTemplatePayloadSchema = z.object({
  template: z.literal('generic-template'),
  templateKey: z.string().min(1).max(MAX_EMAIL_IDENTIFIER_LENGTH),
  templateDataJson: z.string().min(1).max(MAX_TEMPLATE_DATA_JSON_LENGTH),
  businessKey: z.string().min(1).max(MAX_EMAIL_IDENTIFIER_LENGTH),
});

export const EmailPayloadSchema = z.discriminatedUnion('template', [
  RenewalReceiptPayloadSchema,
  TopUpReceiptPayloadSchema,
  AutoTopUpReceiptPayloadSchema,
  PaymentFailedPayloadSchema,
  TopUpFailedPayloadSchema,
  WorkDigestPayloadSchema,
  InvitePayloadSchema,
  GenericTemplatePayloadSchema,
]);

export type RenewalReceiptPayload = z.infer<typeof RenewalReceiptPayloadSchema>;
export type TopUpReceiptPayload = z.infer<typeof TopUpReceiptPayloadSchema>;
export type AutoTopUpReceiptPayload = z.infer<
  typeof AutoTopUpReceiptPayloadSchema
>;
export type PaymentFailedPayload = z.infer<typeof PaymentFailedPayloadSchema>;
export type TopUpFailedPayload = z.infer<typeof TopUpFailedPayloadSchema>;
export type WorkDigestPayload = z.infer<typeof WorkDigestPayloadSchema>;
export type InvitePayload = z.infer<typeof InvitePayloadSchema>;
export type GenericTemplatePayload = z.infer<
  typeof GenericTemplatePayloadSchema
>;
export type EmailPayload = z.infer<typeof EmailPayloadSchema>;

export type LaunchTemplateData<Template extends LaunchEmailTemplate> = Omit<
  Extract<EmailPayload, { template: Template }>,
  'template'
>;

export const EmailSendRequestedSchema = z.object({
  schemaVersion: z.literal(EMAIL_SCHEMA_VERSION),
  eventId: z.uuid(),
  eventType: z.literal(EMAIL_EVENT_TYPE),
  occurredAt: z.iso.datetime(),
  producer: z.literal(EMAIL_PRODUCER),
  brand: z.literal(EMAIL_BRAND),
  recipients: z
    .array(RecipientSchema)
    .min(1)
    .max(MAX_RECIPIENTS_PER_EVENT)
    .refine(
      (recipients) => {
        const seen = new Set<string>();
        for (const recipient of recipients) {
          const key = recipient.email.toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
        }
        return true;
      },
      { error: 'recipient email addresses must be unique (case-insensitive)' },
    ),
  payload: EmailPayloadSchema,
});

export type EmailSendRequested = z.infer<typeof EmailSendRequestedSchema>;

export function parseEmailSendRequested(input: unknown): EmailSendRequested {
  return EmailSendRequestedSchema.parse(input);
}
