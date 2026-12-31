import { createHash } from 'node:crypto';

import type { EmailPayload, LaunchEmailTemplate } from './email-event-schema';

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

export function uuidV5(name: string, namespace: string): string {
  const namespaceBytes = uuidToBytes(namespace);
  const nameBytes = Buffer.from(name, 'utf8');
  const hash = createHash('sha1')
    .update(Buffer.concat([namespaceBytes, nameBytes]))
    .digest();
  const bytes = hash.subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytesToUuid(bytes);
}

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
      return `${payload.kind}:${payload.inviteCode}`;
    case 'generic-template':
      return JSON.stringify([payload.templateKey, payload.businessKey]);
  }
}

export function chunkedBusinessKey(
  baseKey: string,
  chunkIndex: number,
): string {
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
    throw new Error(`Invalid chunk index: ${chunkIndex}`);
  }
  return chunkIndex === 0 ? baseKey : `${baseKey}:r${chunkIndex}`;
}

export function buildEventIdForPayload(
  payload: EmailPayload,
  chunkIndex: number,
): string {
  const businessKey = businessKeyForPayload(payload);
  const chunkBusinessKey = chunkedBusinessKey(businessKey, chunkIndex);

  return buildEmailEventId(payload.template, chunkBusinessKey);
}
