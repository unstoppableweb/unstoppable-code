import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import { CanopyErrorPayloadSchema } from '../errors';

export const REPO_SHADOW_PIN_GRANTS = {
  pin: 'core.repoShadow.pin',
} as const;

export const REPO_SHADOW_PIN_TTL_MS = 60_000;
export const REPO_SHADOW_PIN_MAX_MS = 45 * 60_000;
export const REPO_SHADOW_PIN_RENEW_MS = 20_000;
export const REPO_SHADOW_PIN_RENEW_JITTER_MS = 2_000;
export const REPO_SHADOW_PIN_RENEW_TIMEOUT_MS = 5_000;
export const REPO_SHADOW_PIN_CUTOFF_MARGIN_MS = 5_000;
export const REPO_SHADOW_PIN_QUEUE_WAIT_MS = 10_000;
export const REPO_SHADOW_PIN_PREPARE_MS = 35_000;
export const REPO_SHADOW_PIN_ACQUIRE_RPC_MS = 50_000;

export const CORE_REPO_SHADOW_PIN_ERROR_CODES = [
  'core.repoShadow.invalidScope',
  'core.repoShadow.scopeUnsupported',
  'core.repoShadow.callerRefused',
  'core.repoShadow.noDefaultBranch',
  'core.repoShadow.pinNotFound',
  'core.repoShadow.queueTimeout',
  'core.repoShadow.prepareTimeout',
] as const;

export type CoreRepoShadowPinErrorCode =
  (typeof CORE_REPO_SHADOW_PIN_ERROR_CODES)[number];

export const CoreRepoShadowPinErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_REPO_SHADOW_PIN_ERROR_CODES).optional(),
});

const id = z.string().min(1).max(512);
const pinId = z.string().regex(/^[0-9a-f]{64}$/);

export const CoreRepoShadowPinAcquireParamsSchema = z.strictObject({
  workspaceId: id,
  repoId: id,
  mode: z.enum(['maintenance', 'force']),
});
export type CoreRepoShadowPinAcquireParams = z.output<
  typeof CoreRepoShadowPinAcquireParamsSchema
>;

export const CoreRepoShadowPinAcquireResultSchema = z.strictObject({
  leaseId: pinId,
  path: z.string().regex(/^repo-shadows\/[0-9a-f]{16}\/checkout$/),
  headSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  expiresAt: z.number().int().nonnegative(),
});
export type CoreRepoShadowPinAcquireResult = z.output<
  typeof CoreRepoShadowPinAcquireResultSchema
>;

export const CoreRepoShadowPinParamsSchema = z.strictObject({
  leaseId: pinId,
});

export const CoreRepoShadowPinRenewResultSchema = z.strictObject({
  expiresAt: z.number().int().nonnegative(),
});

export const CoreRepoShadowPinReleaseResultSchema = z.strictObject({
  released: z.boolean(),
});

export const CORE_REPO_SHADOW_PIN_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.repoShadow.pin.acquire': defineCanopyInstruction({
      plane: 'core',
      domain: 'repoShadow',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [REPO_SHADOW_PIN_GRANTS.pin],
      params: CoreRepoShadowPinAcquireParamsSchema,
      result: CoreRepoShadowPinAcquireResultSchema,
      error: CoreRepoShadowPinErrorSchema,
    }),
    'core.repoShadow.pin.renew': defineCanopyInstruction({
      plane: 'core',
      domain: 'repoShadow',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [REPO_SHADOW_PIN_GRANTS.pin],
      params: CoreRepoShadowPinParamsSchema,
      result: CoreRepoShadowPinRenewResultSchema,
      error: CoreRepoShadowPinErrorSchema,
    }),
    'core.repoShadow.pin.release': defineCanopyInstruction({
      plane: 'core',
      domain: 'repoShadow',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [REPO_SHADOW_PIN_GRANTS.pin],
      params: CoreRepoShadowPinParamsSchema,
      result: CoreRepoShadowPinReleaseResultSchema,
      error: CoreRepoShadowPinErrorSchema,
    }),
  });
