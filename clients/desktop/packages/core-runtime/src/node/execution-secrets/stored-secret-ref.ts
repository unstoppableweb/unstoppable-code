import { createHash } from 'node:crypto';

/** The stored-secret families that project `ssr1_` references (CAN-4411). */
export type StoredSecretFamily = 'environment' | 'mcp.server' | 'agent.chat';

const REF_PREFIX = 'ssr1_';
const DOMAIN = 'canopy.stored-secret.v1';

/**
 * The CAN-4411 reference for one stored-secret slot: it names the slot, so it
 * survives restarts and value replacement and reveals nothing about the
 * value. Main and the daemon both call this; a drift would make every read
 * of the other side's bindings `missing`.
 *
 * Design: docs/planning/2026-11-02-can-4411-secret-replies/README.md
 */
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

// One record holds every environment, so a kept value may move between
// environments, as duplicating or reorganizing them does.
export const ENVIRONMENT_SECRET_RECORD = 'config';

/** The `environment` family's slot for one variable of one environment. */
export function environmentSecretSlot(
  environmentId: string,
  key: string,
): string {
  return `${environmentId}/${key}`;
}
