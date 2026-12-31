import { z } from 'zod';
import { inherentOperationErrorSchema } from '../shared';

/**
 * A same-user desktop's takeover of a daemon whose owner process is gone
 * (CAN-6986). Served on ordinary local connections only; the daemon takes the
 * claimant's user and process from the socket, never from these params.
 */
export const CoreRuntimeClaimOwnerParamsSchema = z.strictObject({
  /** The new owner secret, 32 bytes as lowercase hex. */
  secret: z.string().regex(/^[0-9a-f]{64}$/),
});

export const CoreRuntimeClaimOwnerResultSchema = z.strictObject({
  /** Counts accepted takeovers since the daemon started. */
  ownerGeneration: z.number().int().nonnegative(),
});

export const CORE_RUNTIME_CLAIM_OWNER_CODES = {
  ownerAlive: 'core.runtime.claimOwner.ownerAlive',
  ownerUnknown: 'core.runtime.claimOwner.ownerUnknown',
  peerRefused: 'core.runtime.claimOwner.peerRefused',
  invalidState: 'core.runtime.claimOwner.invalidState',
} as const;

export const CoreRuntimeClaimOwnerErrorSchema = inherentOperationErrorSchema([
  CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive,
  CORE_RUNTIME_CLAIM_OWNER_CODES.ownerUnknown,
  CORE_RUNTIME_CLAIM_OWNER_CODES.peerRefused,
  CORE_RUNTIME_CLAIM_OWNER_CODES.invalidState,
]);
