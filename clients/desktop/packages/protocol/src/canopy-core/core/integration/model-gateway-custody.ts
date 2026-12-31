import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
} from '../../definitions';
import { AI_GATEWAY_THINKING_LEVELS } from '../../../ai-gateway-models';
import {
  MODEL_GATEWAY_MAX_BASE_URL_LENGTH,
  MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH,
  MODEL_GATEWAY_MAX_ID_LENGTH,
  MODEL_GATEWAY_MAX_LABEL_LENGTH,
  MODEL_GATEWAY_MAX_MODELS,
  normalizeModelGatewayBaseUrl,
} from '../../../canopy-server';
import {
  gatewayKindSchema,
  personalAiGatewayConfigSchema,
} from '../../../model-gateway';
import { aiGatewayConnectionResultSchema } from '../../../model-gateway/discovery';
import { CANOPY_OUTCOME_UNKNOWN_CODE } from '../../errors';
import { VAULT_EXECUTION_READ_GRANT } from '../vault/execution-secret';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import {
  MODEL_GATEWAY_CREDENTIAL_SAVE_ERROR_CODES,
  ModelGatewayCredentialSaveParamsSchema,
  ModelGatewayCredentialSaveResultSchema,
} from './model-gateway-credential-save-outcome';

export const CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT =
  'core.integration.modelGateway.custody';

export const MODEL_GATEWAY_DOCUMENT_MAX_BYTES = 900_000;

const Id = z.string().min(1).max(512);
const BaseUrl = z.string().max(2048);
const CredentialVersion = z.string().min(1).max(64);
const ExpectedAccountId = Id.nullable().optional();

export const MODEL_GATEWAY_CUSTODY_ERROR_CODES = {
  notServed: 'core.integration.modelGateway.notServed',
  accountChanged: 'core.integration.modelGateway.accountChanged',
  storageUnavailable: 'core.integration.modelGateway.storageUnavailable',
  writeFailed: 'core.integration.modelGateway.writeFailed',
  invalidConfig: 'core.integration.modelGateway.invalidConfig',
  staleConfig: 'core.integration.modelGateway.staleConfig',
  notSeeded: 'core.integration.modelGateway.notSeeded',
} as const;

export const MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE =
  'core.integration.modelGatewayCredential.outsideAccountPolicy' as const satisfies (typeof MODEL_GATEWAY_CREDENTIAL_SAVE_ERROR_CODES)[number];

const C = MODEL_GATEWAY_CUSTODY_ERROR_CODES;
const READ_CODES = [
  C.notServed,
  C.accountChanged,
  C.storageUnavailable,
  C.notSeeded,
] as const;
const WRITE_CODES = [...READ_CODES, C.writeFailed] as const;
const UNSAFE_REPLAY_WRITE_CODES = [
  ...WRITE_CODES,
  CANOPY_OUTCOME_UNKNOWN_CODE,
] as const;

export const CoreIntegrationModelGatewayCredentialSaveParamsSchema =
  ModelGatewayCredentialSaveParamsSchema.extend({
    baseUrl: z.string().max(MODEL_GATEWAY_DOCUMENT_MAX_BYTES),
    apiKey: z
      .string()
      .max(MODEL_GATEWAY_DOCUMENT_MAX_BYTES)
      .meta({ writeOnly: true })
      .describe('Secret input; never echoed, logged or returned.'),
    gatewayId: Id.optional(),
    kind: gatewayKindSchema.optional(),
    expectedAccountId: ExpectedAccountId,
  });

export const CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_SAVE_WIRE_ERROR_CODES = [
  ...MODEL_GATEWAY_CREDENTIAL_SAVE_ERROR_CODES,
  C.notServed,
  C.notSeeded,
  CANOPY_OUTCOME_UNKNOWN_CODE,
] as const;

export const ModelGatewayCredentialStatusParamsSchema = z.strictObject({
  expectedAccountId: ExpectedAccountId,
  organizationId: Id,
  gatewayId: Id.optional(),
  baseUrl: BaseUrl.optional(),
});

export const ModelGatewayCredentialStatusResultSchema = z.strictObject({
  hasKey: z.boolean(),
  maskedSuffix: z.string().max(16).nullable(),
  baseUrlAtSave: BaseUrl,
  updatedAt: CredentialVersion.optional(),
  lastValidatedAt: z.string().max(64).optional(),
  validated: z.boolean().optional(),
  lastError: z.string().max(512).optional(),
  keyForOtherUrl: z.boolean(),
  connectionFingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

export const ModelGatewayCredentialProbeParamsSchema = z.strictObject({
  expectedAccountId: ExpectedAccountId,
  organizationId: Id,
  gatewayId: Id.optional(),
  baseUrl: BaseUrl,
  apiKey: z.string().max(16384).meta({ writeOnly: true }).optional(),
  kind: gatewayKindSchema.optional(),
});
export const ModelGatewayCredentialProbeResultSchema =
  aiGatewayConnectionResultSchema;

export const ModelGatewayRejectionIdentitySchema = z.strictObject({
  accountId: Id,
  organizationId: Id,
  gatewayId: Id.nullable(),
  endpoint: BaseUrl,
  credentialVersion: CredentialVersion,
});

export const ModelGatewayCredentialLeaseParamsSchema = z.strictObject({
  expectedAccountId: ExpectedAccountId,
  organizationId: Id,
  gatewayId: Id.optional(),
  baseUrl: BaseUrl,
});

export const ModelGatewayCredentialLeaseResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('available'),
      value: z
        .string()
        .min(1)
        .max(MODEL_GATEWAY_DOCUMENT_MAX_BYTES)
        .meta({ writeOnly: true }),
      credentialVersion: CredentialVersion,
      rejection: ModelGatewayRejectionIdentitySchema,
    }),
    z.strictObject({ status: z.literal('missing') }),
  ],
);

export const ModelGatewayCredentialGatewayIdsParamsSchema = z.strictObject({
  accountId: Id,
  organizationId: Id,
});
export const ModelGatewayCredentialGatewayIdsResultSchema = z.strictObject({
  gatewayIds: z.array(Id).max(1024),
});

const DeviceGatewayConfigSchema = personalAiGatewayConfigSchema.extend({
  baseUrl: z
    .string()
    .max(MODEL_GATEWAY_MAX_BASE_URL_LENGTH)
    .refine((value) => normalizeModelGatewayBaseUrl(value) !== null)
    .nullable(),
});

export const ModelGatewayDeviceGetParamsSchema = z.strictObject({
  accountId: Id.optional(),
});
export const ModelGatewayDeviceGetResultSchema = z.strictObject({
  organizationId: Id,
  gateway: DeviceGatewayConfigSchema.nullable(),
  gatewayKind: gatewayKindSchema.nullable(),
  revision: z.string().max(128),
  endpointHosts: z.array(z.string().max(2048)).max(8),
  keptAccountRevision: z.string().max(128).nullable().optional(),
});

export const ModelGatewayCredentialClearParamsSchema = z.discriminatedUnion(
  'scope',
  [
    z.strictObject({
      scope: z.literal('gateway'),
      expectedAccountId: ExpectedAccountId,
      organizationId: Id,
      gatewayId: Id.optional(),
    }),
    z.strictObject({
      scope: z.literal('endpoint'),
      accountId: Id,
      organizationId: Id,
      baseUrlFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      gatewayId: Id.optional(),
      wasDefault: z.boolean().optional(),
    }),
    z.strictObject({
      scope: z.literal('removedGateway'),
      accountId: Id,
      organizationId: Id,
      gatewayId: Id,
    }),
  ],
);
export const ModelGatewayCredentialClearResultSchema = z.strictObject({
  outcome: z.enum(['cleared', 'nothingToClear', 'unauthorized']),
});

export const ModelGatewayCredentialClaimLegacyParamsSchema = z.strictObject({
  expectedAccountId: ExpectedAccountId,
  defaults: z
    .array(
      z.strictObject({
        organizationId: Id,
        gatewayId: Id,
        baseUrlFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .max(1024)
    .optional(),
});
export const ModelGatewayCredentialClaimLegacyResultSchema = z.strictObject({
  changed: z.boolean(),
});

export const ModelGatewayCredentialRejectParamsSchema = z.strictObject({
  rejection: ModelGatewayRejectionIdentitySchema,
  status: z.number().int().min(100).max(599),
});
export const ModelGatewayCredentialRejectResultSchema = z.strictObject({
  outcome: z.enum(['recorded', 'ignored', 'stale']),
});

export const ModelGatewayDeviceAdoptParamsSchema = z.strictObject({
  expectedAccountId: ExpectedAccountId,
  accountId: Id,
  organizationId: Id,
  baseUrl: BaseUrl,
  deviceRevision: z.string().max(128),
});
export const ModelGatewayDeviceAdoptResultSchema = z.strictObject({
  key: z.enum(['adopted', 'exists', 'noKey', 'unauthorized']),
  deviceCleared: z.boolean(),
});

export const ModelGatewayDevicePatchSchema = z.strictObject({
  expectedOrganizationId: z.uuid(),
  expectedRevision: z.string().max(128),
  displayName: z
    .string()
    .max(MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH)
    .nullable()
    .optional(),
  baseUrl: z
    .string()
    .max(MODEL_GATEWAY_MAX_BASE_URL_LENGTH)
    .nullable()
    .optional(),
  kind: gatewayKindSchema.nullable().optional(),
  models: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(MODEL_GATEWAY_MAX_ID_LENGTH),
        gatewayId: z.string().min(1).max(MODEL_GATEWAY_MAX_ID_LENGTH),
        label: z.string().min(1).max(MODEL_GATEWAY_MAX_LABEL_LENGTH),
        harness: z.enum(['claude', 'codex']),
        contextWindow: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        supportedThinkingLevels: z
          .array(z.enum(AI_GATEWAY_THINKING_LEVELS))
          .max(AI_GATEWAY_THINKING_LEVELS.length),
        toolSchemaProfile: z.enum(['standard', 'flat']),
      }),
    )
    .max(MODEL_GATEWAY_MAX_MODELS)
    .optional(),
  enabled: z.boolean().optional(),
  onlyThisGateway: z.boolean().optional(),
  promptCachePassthrough: z.boolean().optional(),
  useInCloudChats: z.boolean().optional(),
});

export const ModelGatewayDeviceUpdateParamsSchema = z.strictObject({
  patch: ModelGatewayDevicePatchSchema,
});
export const ModelGatewayDeviceUpdateResultSchema = z.strictObject({
  gateway: DeviceGatewayConfigSchema,
});

export const ModelGatewayDeviceClearParamsSchema = z.strictObject({
  expectedRevision: z.string().max(128),
});
export const ModelGatewayDeviceClearResultSchema = z.strictObject({
  cleared: z.boolean(),
});

export const ModelGatewayDeviceChoiceRecordParamsSchema = z.strictObject({
  choice: z.enum(['conflictNotice', 'keptAccount']),
  accountId: Id,
  revision: z.string().max(128),
});
export const ModelGatewayDeviceChoiceRecordResultSchema = z.strictObject({
  recorded: z.boolean(),
});

export const ModelGatewayCustodyEventSchema = z.strictObject({
  family: z.enum(['model-gateway', 'local-model-gateway']).nullable(),
});
export const ModelGatewayCustodyEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});

export type ModelGatewayCredentialClearParams = z.output<
  typeof ModelGatewayCredentialClearParamsSchema
>;
export type CoreIntegrationModelGatewayCredentialSaveParams = z.output<
  typeof CoreIntegrationModelGatewayCredentialSaveParamsSchema
>;
export type ModelGatewayCredentialLeaseResult = z.output<
  typeof ModelGatewayCredentialLeaseResultSchema
>;
export type ModelGatewayCredentialClearResult = z.output<
  typeof ModelGatewayCredentialClearResultSchema
>;
export type ModelGatewayDeviceAdoptResult = z.output<
  typeof ModelGatewayDeviceAdoptResultSchema
>;
export type ModelGatewayCredentialRejectResult = z.output<
  typeof ModelGatewayCredentialRejectResultSchema
>;
export type ModelGatewayCredentialStatusResult = z.output<
  typeof ModelGatewayCredentialStatusResultSchema
>;
export type ModelGatewayCredentialProbeParams = z.output<
  typeof ModelGatewayCredentialProbeParamsSchema
>;
export type ModelGatewayDeviceGetResult = z.output<
  typeof ModelGatewayDeviceGetResultSchema
>;
export type ModelGatewayCustodyEvent = z.output<
  typeof ModelGatewayCustodyEventSchema
>;

const custody = {
  plane: 'core',
  domain: 'integration',
  version: 1,
  placement: 'core-only',
} as const;

export const CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_SAVE_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.modelGatewayCredential.save': defineCanopyInstruction({
      ...custody,
      params: CoreIntegrationModelGatewayCredentialSaveParamsSchema,
      result: ModelGatewayCredentialSaveResultSchema,
      error: keyedOperationErrorSchema(
        CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_SAVE_WIRE_ERROR_CODES,
      ),
      idempotency: 'keyed',
      abandonedRetry: 'same_idempotency_key',
      requiredGrants: ['core.integration.write'],
    }),
  });

export const CORE_INTEGRATION_MODEL_GATEWAY_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.modelGateway.credential.status': defineCanopyQuery({
      ...custody,
      params: ModelGatewayCredentialStatusParamsSchema,
      result: ModelGatewayCredentialStatusResultSchema,
      error: inherentOperationErrorSchema(READ_CODES),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
    'core.integration.modelGateway.credential.lease': defineCanopyQuery({
      ...custody,
      params: ModelGatewayCredentialLeaseParamsSchema,
      result: ModelGatewayCredentialLeaseResultSchema,
      error: inherentOperationErrorSchema(READ_CODES),
      idempotency: 'inherent',
      requiredGrants: [VAULT_EXECUTION_READ_GRANT],
    }),
    'core.integration.modelGateway.credential.gatewayIds': defineCanopyQuery({
      ...custody,
      params: ModelGatewayCredentialGatewayIdsParamsSchema,
      result: ModelGatewayCredentialGatewayIdsResultSchema,
      error: inherentOperationErrorSchema(READ_CODES),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
    'core.integration.modelGateway.device.get': defineCanopyQuery({
      ...custody,
      params: ModelGatewayDeviceGetParamsSchema,
      result: ModelGatewayDeviceGetResultSchema,
      error: inherentOperationErrorSchema(READ_CODES),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
  });

export const CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_PROBE_CANCEL =
  'core.integration.modelGateway.credential.probe.cancel';

export const CORE_INTEGRATION_MODEL_GATEWAY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.modelGateway.credential.clear': defineCanopyInstruction({
      ...custody,
      params: ModelGatewayCredentialClearParamsSchema,
      result: ModelGatewayCredentialClearResultSchema,
      error: inherentOperationErrorSchema(UNSAFE_REPLAY_WRITE_CODES),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
    'core.integration.modelGateway.credential.claimLegacy':
      defineCanopyInstruction({
        ...custody,
        params: ModelGatewayCredentialClaimLegacyParamsSchema,
        result: ModelGatewayCredentialClaimLegacyResultSchema,
        error: inherentOperationErrorSchema(WRITE_CODES),
        idempotency: 'inherent',
        requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
      }),
    'core.integration.modelGateway.credential.probe': defineCanopyInstruction({
      ...custody,
      params: ModelGatewayCredentialProbeParamsSchema,
      result: ModelGatewayCredentialProbeResultSchema,
      error: inherentOperationErrorSchema([
        ...READ_CODES,
        MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE,
      ]),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
    'core.integration.modelGateway.credential.reject': defineCanopyInstruction({
      ...custody,
      params: ModelGatewayCredentialRejectParamsSchema,
      result: ModelGatewayCredentialRejectResultSchema,
      error: inherentOperationErrorSchema(WRITE_CODES),
      idempotency: 'inherent',
      requiredGrants: [VAULT_EXECUTION_READ_GRANT],
    }),
    'core.integration.modelGateway.device.adopt': defineCanopyInstruction({
      ...custody,
      params: ModelGatewayDeviceAdoptParamsSchema,
      result: ModelGatewayDeviceAdoptResultSchema,
      error: inherentOperationErrorSchema(UNSAFE_REPLAY_WRITE_CODES),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
    'core.integration.modelGateway.device.update': defineCanopyInstruction({
      ...custody,
      params: ModelGatewayDeviceUpdateParamsSchema,
      result: ModelGatewayDeviceUpdateResultSchema,
      error: inherentOperationErrorSchema([
        ...UNSAFE_REPLAY_WRITE_CODES,
        C.invalidConfig,
        C.staleConfig,
      ]),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
    'core.integration.modelGateway.device.clear': defineCanopyInstruction({
      ...custody,
      params: ModelGatewayDeviceClearParamsSchema,
      result: ModelGatewayDeviceClearResultSchema,
      error: inherentOperationErrorSchema(UNSAFE_REPLAY_WRITE_CODES),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
    }),
    'core.integration.modelGateway.device.choice.record':
      defineCanopyInstruction({
        ...custody,
        params: ModelGatewayDeviceChoiceRecordParamsSchema,
        result: ModelGatewayDeviceChoiceRecordResultSchema,
        error: inherentOperationErrorSchema(UNSAFE_REPLAY_WRITE_CODES),
        idempotency: 'inherent',
        requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
      }),
  });

export const CORE_INTEGRATION_MODEL_GATEWAY_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.integration.modelGateway.events': defineCanopyStream({
      ...custody,
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT],
      params: ModelGatewayCustodyEventsParamsSchema,
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: ModelGatewayCustodyEventSchema,
      end: CanopyStreamEndSchema.extend({
        error: inherentOperationErrorSchema(READ_CODES).nullable(),
      }),
      error: inherentOperationErrorSchema(READ_CODES),
    }),
  });

export const CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_OPERATIONS: readonly string[] =
  [
    ...Object.keys(CORE_INTEGRATION_MODEL_GATEWAY_QUERY_DEFINITIONS),
    ...Object.keys(CORE_INTEGRATION_MODEL_GATEWAY_INSTRUCTION_DEFINITIONS),
    ...Object.keys(CORE_INTEGRATION_MODEL_GATEWAY_STREAM_DEFINITIONS),
  ];

export const CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_PREFIX =
  'core.integration.modelGateway.';
