import { createHash } from 'node:crypto';

export function advisorChatCommandId(idempotencyKey: string): string {
  return `app-advisor-action-${createHash('sha256')
    .update(idempotencyKey)
    .digest('hex')
    .slice(0, 40)}`;
}
