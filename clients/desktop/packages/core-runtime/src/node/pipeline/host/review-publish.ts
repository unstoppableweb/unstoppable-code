import { createHash } from 'node:crypto';

const REVIEW_PUBLISH_WIRE_KEY_MAX_LENGTH = 512;

export function reviewPublishWireKey(idempotencyKey: string): string {
  return idempotencyKey.length <= REVIEW_PUBLISH_WIRE_KEY_MAX_LENGTH
    ? idempotencyKey
    : `sha256:${createHash('sha256').update(idempotencyKey).digest('hex')}`;
}
