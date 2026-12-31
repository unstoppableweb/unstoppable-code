import { z } from 'zod';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_RUNTIME_CLAIM_OWNER_REFUSE_WHILE_OWNER_RUNS_REVISION = 2;

export const CoreRuntimeClaimOwnerParamsSchema = z.strictObject({
  secret: z.string().regex(/^[0-9a-f]{64}$/),
  refuseWhileOwnerRuns: z.boolean().optional(),
});

export const CoreRuntimeClaimOwnerResultSchema = z.strictObject({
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
