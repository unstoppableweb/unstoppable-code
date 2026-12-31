import {
  EMAIL_EVENT_TYPE,
  EMAIL_SCHEMA_VERSION,
  isLaunchEmailTemplate,
  type EmailSendRequested,
  type LaunchEmailTemplate,
} from './email-event-schema';

export interface EmailEventAttributes {
  eventId: string;
  eventType: typeof EMAIL_EVENT_TYPE;
  template: LaunchEmailTemplate;
  schemaVersion: string;
}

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

export const SUPPORTED_SCHEMA_VERSIONS: readonly string[] = [
  String(EMAIL_SCHEMA_VERSION),
];

export function isSupportedSchemaVersion(
  version: string | undefined,
): version is string {
  return version !== undefined && SUPPORTED_SCHEMA_VERSIONS.includes(version);
}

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
