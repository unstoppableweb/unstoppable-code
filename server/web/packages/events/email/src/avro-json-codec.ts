import {
  EmailSendRequestedSchema,
  isLaunchEmailTemplate,
  payloadRecordName,
  type EmailPayload,
  type EmailSendRequested,
  type LaunchEmailTemplate,
  type Recipient,
} from './email-event-schema';

/**
 * Avro-JSON union codec for `EMAIL_SEND_REQUESTED`.
 *
 * The Pub/Sub message body is the Avro **JSON** encoding of the event. Two
 * constructs need explicit wrapping/unwrapping relative to the plain JS object:
 *
 *   1. Nullable fields (Avro `["null",T]`) — a non-null value is encoded
 *      under its Avro primitive name; a null value is encoded as `null`.
 *   2. The `payload` union of named records — encoded as
 *      `{ "<RecordName>": { ...fields } }`.
 *
 * Everything else (envelope scalars, the recipients array, and non-nullable
 * numeric fields) is encoded verbatim.
 *
 * The nullable-field tables below mirror the generated `.avsc`; a contract test
 * cross-checks them against the committed schema so they cannot silently drift.
 */

export type AvroJsonValue =
  | string
  | number
  | boolean
  | null
  | AvroJsonValue[]
  | { [key: string]: AvroJsonValue };

export type AvroJsonObject = { [key: string]: AvroJsonValue };

/** Nullable string fields on the `Recipient` record. */
const RECIPIENT_NULLABLE_FIELDS = ['name'] as const;

/** Nullable fields per payload record, keyed by template. */
const PAYLOAD_NULLABLE_FIELDS: Record<LaunchEmailTemplate, readonly string[]> =
  {
    'renewal-receipt': [
      'productKey',
      'periodStart',
      'periodEnd',
      'paymentIntentId',
    ],
    'top-up-receipt': [],
    'auto-top-up-receipt': [],
    'payment-failed': ['productKey'],
    'top-up-failed': ['reason'],
    'work-digest': [
      'subjectName',
      'totalCostUsd',
      'previousTotalCostUsd',
      'previousPullRequestsMerged',
      'previousPlanCount',
      'previousWorktreeCount',
    ],
    invite: [
      'senderName',
      'organizationName',
      'groupName',
      'role',
      'planName',
      'personalMessage',
      'expiresAt',
    ],
    'generic-template': [],
  };

const WORK_DIGEST_NULLABLE_DOUBLE_FIELDS = [
  'totalCostUsd',
  'previousTotalCostUsd',
  'previousPullRequestsMerged',
  'previousPlanCount',
  'previousWorktreeCount',
] as const;

/** Exposed for the drift test (kept internal to the codec otherwise). */
export const __codecNullableFields = {
  recipient: RECIPIENT_NULLABLE_FIELDS,
  payload: PAYLOAD_NULLABLE_FIELDS,
} as const;

function encodeNullableString(value: string | null): AvroJsonValue {
  return value === null ? null : { string: value };
}

function encodeNullableDouble(value: number | null): AvroJsonValue {
  return value === null ? null : { double: value };
}

function decodeNullableString(
  value: AvroJsonValue,
  field: string,
): string | null {
  if (value === null) return null;
  if (
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.string === 'string'
  ) {
    return value.string;
  }
  throw new Error(
    `Malformed Avro-JSON for nullable field "${field}": expected null or { string }`,
  );
}

function decodeNullableDouble(
  value: AvroJsonValue,
  field: string,
): number | null {
  if (value === null) return null;
  if (
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.double === 'number'
  ) {
    return value.double;
  }
  throw new Error(
    `Malformed Avro-JSON for nullable field "${field}": expected null or { double }`,
  );
}

function decodeRecord(
  record: AvroJsonObject,
  nullableFields: readonly string[],
  nullableDoubleFields: readonly string[] = [],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const nullable = new Set(nullableFields);
  const nullableDoubles = new Set(nullableDoubleFields);
  for (const [key, value] of Object.entries(record)) {
    out[key] = nullableDoubles.has(key)
      ? decodeNullableDouble(value, key)
      : nullable.has(key)
        ? decodeNullableString(value, key)
        : value;
  }
  // Every nullable field is generated with an Avro `"default": null`, which is
  // what lets a reader accept a record a producer wrote before that field
  // existed. This hand-rolled codec has to honor that default explicitly:
  // without it, a message published by an older producer decodes to an object
  // missing the key entirely and the Zod parse below rejects it as `Required`,
  // turning a deliberately backward-compatible schema change into a hard
  // failure for every message already in the topic when the worker rolls out.
  for (const key of [...nullableFields, ...nullableDoubleFields]) {
    if (!(key in out)) out[key] = null;
  }
  return out;
}

function encodeRecipient(recipient: Recipient): AvroJsonObject {
  return {
    email: recipient.email,
    name: encodeNullableString(recipient.name),
  };
}

function assertNever(value: never): never {
  throw new Error(`Unsupported email payload: ${JSON.stringify(value)}`);
}

function encodePayload(payload: EmailPayload): AvroJsonObject {
  let record: AvroJsonObject;
  switch (payload.template) {
    case 'renewal-receipt':
      record = {
        template: payload.template,
        subscriptionId: payload.subscriptionId,
        productKey: encodeNullableString(payload.productKey),
        amountUsd: payload.amountUsd,
        periodStart: encodeNullableString(payload.periodStart),
        periodEnd: encodeNullableString(payload.periodEnd),
        paymentIntentId: encodeNullableString(payload.paymentIntentId),
      };
      break;
    case 'top-up-receipt':
    case 'auto-top-up-receipt':
      record = {
        template: payload.template,
        amountUsd: payload.amountUsd,
        paymentIntentId: payload.paymentIntentId,
      };
      break;
    case 'payment-failed':
      record = {
        template: payload.template,
        subscriptionId: payload.subscriptionId,
        productKey: encodeNullableString(payload.productKey),
        periodStart: payload.periodStart,
        attempt: payload.attempt,
        nextRetryAt: payload.nextRetryAt,
        reason: payload.reason,
      };
      break;
    case 'top-up-failed':
      record = {
        template: payload.template,
        amountUsd: payload.amountUsd,
        paymentIntentId: payload.paymentIntentId,
        reason: encodeNullableString(payload.reason),
      };
      break;
    case 'work-digest':
      record = {
        template: payload.template,
        digestId: payload.digestId,
        subjectType: payload.subjectType,
        cadence: payload.cadence,
        subjectName: encodeNullableString(payload.subjectName),
        periodStart: payload.periodStart,
        periodEnd: payload.periodEnd,
        headline: payload.headline,
        executiveSummaryMarkdown: payload.executiveSummaryMarkdown,
        viewUrl: payload.viewUrl,
        unsubscribeUrl: payload.unsubscribeUrl,
        turnCount: payload.turnCount,
        worktreeCount: payload.worktreeCount,
        pullRequestsMerged: payload.pullRequestsMerged,
        planCount: payload.planCount,
        contributorCount: payload.contributorCount,
        variant: payload.variant,
        totalCostUsd: encodeNullableDouble(payload.totalCostUsd),
        previousTotalCostUsd: encodeNullableDouble(
          payload.previousTotalCostUsd,
        ),
        previousPullRequestsMerged: encodeNullableDouble(
          payload.previousPullRequestsMerged,
        ),
        previousPlanCount: encodeNullableDouble(payload.previousPlanCount),
        previousWorktreeCount: encodeNullableDouble(
          payload.previousWorktreeCount,
        ),
      };
      break;
    case 'invite':
      record = {
        template: payload.template,
        kind: payload.kind,
        inviteCode: payload.inviteCode,
        inviteUrl: payload.inviteUrl,
        senderName: encodeNullableString(payload.senderName),
        organizationName: encodeNullableString(payload.organizationName),
        groupName: encodeNullableString(payload.groupName),
        role: encodeNullableString(payload.role),
        planName: encodeNullableString(payload.planName),
        personalMessage: encodeNullableString(payload.personalMessage),
        expiresAt: encodeNullableString(payload.expiresAt),
      };
      break;
    case 'generic-template':
      record = {
        template: payload.template,
        templateKey: payload.templateKey,
        templateDataJson: payload.templateDataJson,
        businessKey: payload.businessKey,
      };
      break;
    default:
      return assertNever(payload);
  }
  return { [payloadRecordName(payload.template)]: record };
}

/**
 * Encode a (validated) event into its Avro-JSON union representation. The
 * publisher validates with Zod before calling this; see `serializeEmailEvent`.
 */
export function encodeEmailEventToAvroJson(
  event: EmailSendRequested,
): AvroJsonObject {
  return {
    schemaVersion: event.schemaVersion,
    eventId: event.eventId,
    eventType: event.eventType,
    occurredAt: event.occurredAt,
    producer: event.producer,
    brand: event.brand,
    recipients: event.recipients.map(encodeRecipient),
    payload: encodePayload(event.payload),
  };
}

function isPlainObject(value: unknown): value is AvroJsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodePayload(value: AvroJsonValue): unknown {
  if (!isPlainObject(value)) {
    throw new Error('Malformed Avro-JSON payload union: expected an object');
  }
  const keys = Object.keys(value);
  if (keys.length !== 1) {
    throw new Error(
      `Malformed Avro-JSON payload union: expected exactly one branch, got ${keys.length}`,
    );
  }
  const [recordName] = keys;
  const inner = value[recordName];
  if (!isPlainObject(inner)) {
    throw new Error(
      `Malformed Avro-JSON payload union branch "${recordName}": expected an object`,
    );
  }
  const template = inner.template;
  if (
    !isLaunchEmailTemplate(template) ||
    payloadRecordName(template) !== recordName
  ) {
    throw new Error(
      `Malformed Avro-JSON payload union: branch "${recordName}" does not match its template discriminant`,
    );
  }
  return decodeRecord(
    inner,
    PAYLOAD_NULLABLE_FIELDS[template],
    template === 'work-digest' ? WORK_DIGEST_NULLABLE_DOUBLE_FIELDS : [],
  );
}

/**
 * Decode and validate an Avro-JSON union representation back to an event.
 */
export function decodeEmailEventFromAvroJson(
  json: unknown,
): EmailSendRequested {
  if (!isPlainObject(json)) {
    throw new Error('Malformed Avro-JSON event: expected an object');
  }
  const recipients = json.recipients;
  if (!Array.isArray(recipients)) {
    throw new Error('Malformed Avro-JSON event: recipients must be an array');
  }
  const decoded = {
    schemaVersion: json.schemaVersion,
    eventId: json.eventId,
    eventType: json.eventType,
    occurredAt: json.occurredAt,
    producer: json.producer,
    brand: json.brand,
    recipients: recipients.map((recipient) => {
      if (!isPlainObject(recipient)) {
        throw new Error('Malformed Avro-JSON recipient: expected an object');
      }
      return decodeRecord(recipient, RECIPIENT_NULLABLE_FIELDS);
    }),
    payload: decodePayload(json.payload),
  };
  return EmailSendRequestedSchema.parse(decoded);
}

/**
 * Validate an event and serialize it to the Pub/Sub message body string
 * (Avro-JSON union representation). This is the publisher's encode path.
 */
export function serializeEmailEvent(event: EmailSendRequested): string {
  const validated = EmailSendRequestedSchema.parse(event);
  return JSON.stringify(encodeEmailEventToAvroJson(validated));
}

/**
 * Parse a Pub/Sub message body string and validate it as an event. This is the
 * worker's decode path.
 */
export function deserializeEmailEvent(body: string): EmailSendRequested {
  const json: unknown = JSON.parse(body);
  return decodeEmailEventFromAvroJson(json);
}
