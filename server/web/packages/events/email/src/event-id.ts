import { createHash } from 'node:crypto';

import type { EmailPayload, LaunchEmailTemplate } from './email-event-schema';

/**
 * Deterministic event identity.
 *
 * `eventId` is a UUID v5 derived from a checked-in namespace plus a stable
 * per-template business key. Deterministic IDs give correlation across the
 * publisher and worker and prepare for future idempotency (CAN-1763); they do
 * not by themselves make the stateless MVP idempotent.
 *
 * Business keys are derived below from the validated payload. Every field a
 * business key references must be non-null at publish time.
 */

/** Checked-in namespace UUID for all email event IDs. Do not change. */
export const EMAIL_EVENT_ID_NAMESPACE = '3f2b1c8e-7a6d-5e4f-9b2a-1c0d8e7f6a5b';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuidToBytes(uuid: string): Buffer {
  if (!UUID_PATTERN.test(uuid)) {
    throw new Error(`Invalid UUID namespace: ${uuid}`);
  }
  return Buffer.from(uuid.replace(/-/g, ''), 'hex');
}

function bytesToUuid(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

/** RFC 4122 UUID v5 (SHA-1, name-based) — dependency-free implementation. */
export function uuidV5(name: string, namespace: string): string {
  const namespaceBytes = uuidToBytes(namespace);
  const nameBytes = Buffer.from(name, 'utf8');
  const hash = createHash('sha1')
    .update(Buffer.concat([namespaceBytes, nameBytes]))
    .digest();
  const bytes = hash.subarray(0, 16);
  // Set the version (5) and the RFC 4122 variant bits.
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytesToUuid(bytes);
}

/**
 * Build the deterministic `eventId` for a launch email event.
 *
 * The template is folded into the hashed name so two templates that happen to
 * share a business key (e.g. `top-up-receipt` and `auto-top-up-receipt` both
 * keyed on `paymentIntentId`) never collide on the same ID.
 */
export function buildEmailEventId(
  template: LaunchEmailTemplate,
  businessKey: string,
): string {
  if (businessKey.length === 0) {
    throw new Error(
      `Cannot build an email event ID for "${template}": business key is empty`,
    );
  }
  return uuidV5(`${template}:${businessKey}`, EMAIL_EVENT_ID_NAMESPACE);
}

/** Derive the stable business occurrence key for a validated email payload. */
export function businessKeyForPayload(payload: EmailPayload): string {
  switch (payload.template) {
    case 'renewal-receipt':
      if (payload.periodStart === null) {
        throw new Error(
          'renewal-receipt requires periodStart for its stable business key',
        );
      }
      return `${payload.subscriptionId}:${payload.periodStart}`;
    case 'payment-failed':
      return `${payload.subscriptionId}:${payload.periodStart}:${payload.attempt}`;
    case 'top-up-receipt':
    case 'auto-top-up-receipt':
    case 'top-up-failed':
      return payload.paymentIntentId;
    case 'work-digest':
      return payload.digestId;
    case 'invite':
      // Resends intentionally retain the same deterministic identity today.
      // Revisit this key when durable worker idempotency lands (CAN-1763), or
      // later resend attempts would be dropped as duplicates.
      return `${payload.kind}:${payload.inviteCode}`;
    case 'generic-template':
      // Unlike every closed launch branch, the publisher owns this value.
      // Encode the pair structurally because either identifier may contain `:`.
      return JSON.stringify([payload.templateKey, payload.businessKey]);
  }
}

/**
 * Apply the chunk-suffix rule for oversized recipient sets split publisher-side.
 * Chunk 0 keeps the base key (the common single-event case); chunk `k >= 1`
 * appends `:r<k>` so each chunk yields a distinct, stable event ID.
 */
export function chunkedBusinessKey(
  baseKey: string,
  chunkIndex: number,
): string {
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
    throw new Error(`Invalid chunk index: ${chunkIndex}`);
  }
  return chunkIndex === 0 ? baseKey : `${baseKey}:r${chunkIndex}`;
}

/** Build a deterministic event ID directly from its payload and chunk index. */
export function buildEventIdForPayload(
  payload: EmailPayload,
  chunkIndex: number,
): string {
  const businessKey = businessKeyForPayload(payload);
  const chunkBusinessKey = chunkedBusinessKey(businessKey, chunkIndex);

  return buildEmailEventId(payload.template, chunkBusinessKey);
}
