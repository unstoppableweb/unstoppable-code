import { createHash } from 'node:crypto';

export type StoredSecretFamily = 'environment' | 'mcp.server' | 'agent.chat';

const REF_PREFIX = 'ssr1_';
const DOMAIN = 'canopy.stored-secret.v1';

export function storedSecretRef(
  family: StoredSecretFamily,
  record: string,
  slot: string,
): string {
  const digest = createHash('sha256')
    .update([DOMAIN, family, record, slot].join('\0'))
    .digest('base64url');
  return `${REF_PREFIX}${digest}`;
}

export const ENVIRONMENT_SECRET_RECORD = 'config';

export function environmentSecretSlot(
  environmentId: string,
  key: string,
): string {
  return `${environmentId}/${key}`;
}
