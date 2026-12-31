import { z } from 'zod';
import {
  DATA_SHARING_OPT_IN_FEATURES,
  type DataSharingOptInFeature,
} from '../../../canopy-server';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

/**
 * Local-only desktop grant for `core.config.telemetrySharing.enable`
 * (CAN-3745 RC-7, CAN-9905). Issued only to the launching desktop's proven
 * peer, never to ordinary same-user peers, renderer windows, or remote clients.
 */
export const CORE_CONFIG_TELEMETRY_SHARING_GRANTS = {
  write: 'core.config.telemetrySharing.write',
} as const;

export const CORE_CONFIG_TELEMETRY_SHARING_OPERATIONS = [
  'core.config.telemetrySharing.enable',
] as const;

export const CORE_CONFIG_TELEMETRY_SHARING_SCOPES = [
  'metadata',
  'plans',
  'summaries',
  'transcripts',
] as const;

export type CoreConfigTelemetrySharingScopeKey =
  (typeof CORE_CONFIG_TELEMETRY_SHARING_SCOPES)[number];

export const CoreConfigTelemetrySharingScopeKeySchema = z.enum(
  CORE_CONFIG_TELEMETRY_SHARING_SCOPES,
);

/**
 * Closed consent mapping from feature to required telemetry-sharing scopes
 * (with `metadata` prerequisite first). Mirrors
 * `@canopy/ui-shared/lib/data-sharing-features#DATA_SHARING_OPT_IN_SCOPES`.
 */
export const CORE_CONFIG_TELEMETRY_SHARING_OPT_IN_SCOPES: Readonly<
  Record<DataSharingOptInFeature, readonly CoreConfigTelemetrySharingScopeKey[]>
> = Object.freeze({
  'feed-activity': Object.freeze(['metadata', 'plans', 'summaries'] as const),
  statistics: Object.freeze(['metadata', 'plans'] as const),
  'member-profiles': Object.freeze(['metadata', 'plans'] as const),
  leaderboards: Object.freeze(['metadata', 'plans'] as const),
  'implemented-plans': Object.freeze(['metadata', 'plans'] as const),
  'organization-memory': Object.freeze(['metadata', 'transcripts'] as const),
  'shared-projects': Object.freeze(['metadata'] as const),
});

export const CoreConfigTelemetrySharingRefusalSchema = z.enum([
  'invalid-request',
  'not-member',
  'account-unavailable',
  'enforcement-unavailable',
  'preferences-unavailable',
  'organization-prohibited',
  'save-failed',
]);

export type CoreConfigTelemetrySharingRefusal = z.output<
  typeof CoreConfigTelemetrySharingRefusalSchema
>;

export const CoreConfigTelemetrySharingEnableParamsSchema = z.strictObject({
  feature: z.enum(DATA_SHARING_OPT_IN_FEATURES),
  /**
   * Target organization UUID, or `null` for personal (`private`) opt-in.
   * `null` is permitted only for `'shared-projects'`.
   */
  organizationId: z.string().nullable(),
  /**
   * Active Cloud account ID observed by the calling host (CAN-9905 / CAN-6997).
   * Required so the daemon verifies its custody holds the exact same account
   * before writing telemetry-sharing consent; absent or mismatched custody
   * fails closed with `account-unavailable`.
   */
  expectedAccountId: z.string().min(1).max(256),
});

export type CoreConfigTelemetrySharingEnableParams = z.output<
  typeof CoreConfigTelemetrySharingEnableParamsSchema
>;

export const CoreConfigTelemetrySharingEnableResultSchema =
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('saved'),
      changedScopes: z.array(CoreConfigTelemetrySharingScopeKeySchema),
      skippedScopes: z.array(CoreConfigTelemetrySharingScopeKeySchema),
    }),
    z.strictObject({
      status: z.literal('refused'),
      reason: CoreConfigTelemetrySharingRefusalSchema,
    }),
  ]);

export type CoreConfigTelemetrySharingEnableResult = z.output<
  typeof CoreConfigTelemetrySharingEnableResultSchema
>;

export const CoreConfigTelemetrySharingEnableErrorSchema =
  inherentOperationErrorSchema(['core.config.invalidState']);

export const CORE_CONFIG_TELEMETRY_SHARING_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.config.telemetrySharing.enable': defineCanopyInstruction({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_TELEMETRY_SHARING_GRANTS.write],
      params: CoreConfigTelemetrySharingEnableParamsSchema,
      result: CoreConfigTelemetrySharingEnableResultSchema,
      error: CoreConfigTelemetrySharingEnableErrorSchema,
    }),
  });

export * from './telemetry-sync';
