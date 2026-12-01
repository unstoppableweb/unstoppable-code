import {
  EMAIL_EVENT_TYPE,
  EMAIL_SCHEMA_VERSION,
  isLaunchEmailTemplate,
  type EmailSendRequested,
  type LaunchEmailTemplate,
} from './email-event-schema';

/**
 * Pub/Sub message attribute contract.
 *
 * The message **body** is the Avro-JSON-encoded event; the message
 * **attributes** are all string-valued and are validated by the worker BEFORE
 * the body is decoded. Attributes let the worker route/filter and reject
 * unknown schema versions without paying for a full decode.
 */
export interface EmailEventAttributes {
  eventId: string;
  eventType: typeof EMAIL_EVENT_TYPE;
  template: LaunchEmailTemplate;
  /** Stringified `schemaVersion` (attributes are always strings). */
  schemaVersion: string;
}

/** Build the outgoing Pub/Sub attributes for an event (publisher side). */
export function buildEmailEventAttributes(
  event: EmailSendRequested,
): EmailEventAttributes {
  return {
    eventId: event.eventId,
    eventType: EMAIL_EVENT_TYPE,
    template: event.payload.template,
    schemaVersion: String(event.schemaVersion),
  };
}

/** The set of `schemaVersion` attribute values this contract revision accepts. */
export const SUPPORTED_SCHEMA_VERSIONS: readonly string[] = [
  String(EMAIL_SCHEMA_VERSION),
];

export function isSupportedSchemaVersion(
  version: string | undefined,
): version is string {
  return version !== undefined && SUPPORTED_SCHEMA_VERSIONS.includes(version);
}

/**
 * Validate and narrow raw Pub/Sub attributes (worker side). Throws when a
 * required attribute is missing or malformed. Unknown/unsupported schema
 * versions throw so the worker nacks the message rather than acking one it
 * cannot safely process.
 */
export function parseEmailEventAttributes(
  attributes: Record<string, string | undefined>,
): EmailEventAttributes {
  const { eventId, eventType, template, schemaVersion } = attributes;

  if (typeof eventId !== 'string' || eventId.length === 0) {
    throw new Error('Missing or empty attribute: eventId');
  }
  if (eventType !== EMAIL_EVENT_TYPE) {
    throw new Error(
      `Unexpected attribute eventType: ${String(eventType)} (expected ${EMAIL_EVENT_TYPE})`,
    );
  }
  if (!isLaunchEmailTemplate(template)) {
    throw new Error(`Unknown attribute template: ${String(template)}`);
  }
  if (!isSupportedSchemaVersion(schemaVersion)) {
    throw new Error(
      `Unsupported attribute schemaVersion: ${String(schemaVersion)}`,
    );
  }

  return {
    eventId,
    eventType: EMAIL_EVENT_TYPE,
    template,
    schemaVersion,
  };
}
