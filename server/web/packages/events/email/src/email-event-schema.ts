import { z } from 'zod';

/**
 * Source of truth for the `EMAIL_SEND_REQUESTED` domain event contract.
 *
 * This Zod schema is the single source of truth for the wire shape. The Avro
 * `.avsc` schema registered with Pub/Sub is generated deterministically from
 * this schema by `scripts/generate-email-event-avro.ts`; see that script and
 * `avro-json-codec.ts` for the encode/decode plumbing.
 *
 * IMPORTANT: the field declaration order below is significant — the generator
 * preserves property order when emitting Avro record fields, so re-ordering
 * these fields changes the generated `.avsc` bytes (and its committed digest).
 */

/** Fixed envelope constants shared by the publisher and the worker. */
export const EMAIL_EVENT_TYPE = 'EMAIL_SEND_REQUESTED' as const;
export const EMAIL_SCHEMA_VERSION = 1 as const;
export const EMAIL_PRODUCER = 'CANOPY_WEB' as const;
export const EMAIL_BRAND = 'UNSTOPPABLE_CODE' as const;

/** Maximum recipients carried by a single event (publisher chunks past this). */
export const MAX_RECIPIENTS_PER_EVENT = 50 as const;
/** Maximum length of a normalized recipient display name. */
export const MAX_RECIPIENT_NAME_LENGTH = 200 as const;
/** Maximum length of an (untrusted) failure reason string. */
export const MAX_REASON_LENGTH = 1000 as const;
/** Maximum length of an opaque template-specific identifier. */
export const MAX_EMAIL_IDENTIFIER_LENGTH = 200 as const;
/** Maximum length of an HTTP(S) URL rendered by an email template. */
export const MAX_EMAIL_URL_LENGTH = 2048 as const;
/**
 * Maximum length of an LLM-authored email body section.
 *
 * The renderer runs a scanning regex over this value twice (HTML and text) on
 * the shared email worker's single event loop, and Pub/Sub itself allows 10MB —
 * so an oversized value does not just make one ugly email, it stalls receipts
 * and payment mail queued behind it. The producer bounds the normal path with
 * `maxTokens`, but the schema is the trust boundary, and every other free-form
 * string in this contract is already capped.
 *
 * Sized well above a 2–4 sentence executive summary plus its markdown so a
 * legitimate body is never truncated.
 */
export const MAX_EMAIL_BODY_SECTION_LENGTH = 20_000 as const;
/** Maximum length of the opaque JSON blob carried by a generic template. */
export const MAX_TEMPLATE_DATA_JSON_LENGTH = 20_000 as const;

/**
 * The exact launch template set. Adding a template is an additive contract
 * change (new Avro union branch) and must follow the schema-change procedure.
 */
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

/** Narrow an unknown value to one of the closed launch templates. */
export function isLaunchEmailTemplate(
  value: unknown,
): value is LaunchEmailTemplate {
  return (
    typeof value === 'string' &&
    LAUNCH_EMAIL_TEMPLATES.some((template) => template === value)
  );
}

/** Stamp a launch-template discriminant onto its template-specific data. */
export type EmailPayloadOf<Template extends LaunchEmailTemplate, Data> = {
  template: Template;
} & Data;

/**
 * Deterministic Avro record name for a payload union branch. Used by BOTH the
 * generator (to name the `.avsc` union records) and the Avro-JSON codec (to
 * wrap/unwrap the union), so the two can never disagree on branch names.
 */
export function payloadRecordName(template: LaunchEmailTemplate): string {
  const pascal = template
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return `${pascal}Payload`;
}

/** A single, isolated recipient. Names are pre-normalized by the publisher. */
export const RecipientSchema = z
  .object({
    email: z.email(),
    name: z.string().max(MAX_RECIPIENT_NAME_LENGTH).nullable(),
  })
  // Contract invariant (validated, never transformed here): a non-null name is
  // already trimmed and non-empty; empty names must be normalized to `null` by
  // the publisher before the event is constructed.
  .refine(
    (recipient) =>
      recipient.name === null ||
      (recipient.name.length > 0 && recipient.name === recipient.name.trim()),
    { path: ['name'], error: 'name must be trimmed and non-empty, or null' },
  );

export type Recipient = z.infer<typeof RecipientSchema>;

// Field schemas are written inline (fresh instances, never a reused variable) so
// `z.toJSONSchema` inlines each field rather than emitting `$ref`/`$defs`, which
// the deterministic Avro generator does not support:
//   - ISO-8601 timestamp: z.iso.datetime()
//   - non-empty identifier: z.string().min(1)
//   - monetary USD (finite, non-negative): z.number().finite().nonnegative()

/**
 * Closed payload union. Each variant is a first-class named shape that stamps
 * its own `template` discriminant. The exported payload types below are inferred
 * from these schemas so their runtime and TypeScript shapes cannot drift. Field
 * order is significant (see file header).
 */
export const RenewalReceiptPayloadSchema = z.object({
  template: z.literal('renewal-receipt'),
  subscriptionId: z.string().min(1),
  productKey: z.string().min(1).nullable(),
  amountUsd: z.number().finite().nonnegative(),
  periodStart: z.iso.datetime().nullable(),
  periodEnd: z.iso.datetime().nullable(),
  paymentIntentId: z.string().min(1).nullable(),
});

/**
 * @deprecated Publish `generic-template` with `templateKey: 'top-up-receipt'` instead.
 * This closed branch stays only so events already in flight still render.
 */
export const TopUpReceiptPayloadSchema = z.object({
  template: z.literal('top-up-receipt'),
  amountUsd: z.number().finite().nonnegative(),
  paymentIntentId: z.string().min(1),
});

/**
 * @deprecated Publish `generic-template` with `templateKey: 'auto-top-up-receipt'` instead.
 * This closed branch stays only so events already in flight still render.
 */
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

/**
 * @deprecated Publish `generic-template` with `templateKey: 'top-up-failed'` instead.
 * This closed branch stays only so events already in flight still render.
 */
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
  /**
   * LLM-authored and used in the Subject. `subjectName` also reaches that
   * header for organization digests.
   *
   * Deliberately NOT `.regex(/^[^\r\n]*$/)` here. A pattern does not survive
   * into the generated Avro schema, and `generate-email-event-avro.ts` rejects
   * standalone patterns outright rather than emit a constraint that only the
   * TypeScript consumer would enforce — a non-TS producer reading the shared
   * `.avsc` would have no idea it existed. Header sanitization therefore lives
   * where it is actually applied, in `work-digest.tsx`, which strips control
   * characters from both header-bound values before either becomes a header.
   */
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

/**
 * Open template envelope whose data shape is owned by the worker's per-key
 * allowlist. `templateDataJson` is opaque to this contract. The worker also
 * enforces `templateKey` charset and control-character rules because the Avro
 * generator rejects standalone string patterns (see `work-digest.headline`).
 */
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

/** Template-specific data accepted before the discriminant is stamped on. */
export type LaunchTemplateData<Template extends LaunchEmailTemplate> = Omit<
  Extract<EmailPayload, { template: Template }>,
  'template'
>;

/**
 * The versioned `EMAIL_SEND_REQUESTED` event. Envelope field order is
 * significant (see file header).
 */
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
    // Contract invariant: addresses are unique case-insensitively.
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

/** Parse and validate an unknown value as an `EmailSendRequested` event. */
export function parseEmailSendRequested(input: unknown): EmailSendRequested {
  return EmailSendRequestedSchema.parse(input);
}
