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
  organizationId: z.string().nullable(),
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
