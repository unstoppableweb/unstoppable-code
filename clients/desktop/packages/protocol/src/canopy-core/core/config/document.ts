import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import { CanopyJsonValueSchema, type CanopyErrorPayload } from '../../errors';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { CONFIG_GRANTS } from './operations';

export const ConfigDocumentRevisionSchema = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/);
export type ConfigDocumentRevision = z.output<
  typeof ConfigDocumentRevisionSchema
>;

export const ConfigDocumentKeySchema = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9]{0,127}$/);

export const CONFIG_DOCUMENT_MAX_KEYS = 1024;

export const CONFIG_DOCUMENT_REFUSED_KEYS = [
  'approvalDefaults',
  'claudeModAdmissions',
  'claudeModsDisabled',
  'claudeProjectServerAdmissions',
  'claudeProjectServerRefusals',
  'accountProxyConnection',
  'copilotAccount',
  'cursorEnabled',
  'browserSharedProfile',
] as const;

export const CONFIG_DOCUMENT_DAEMON_OWNED_KEYS = [
  'cursorEnabled',
  'copilotVaultSelection',
] as const;

export const CONFIG_DOCUMENT_DROPPED_KEYS = [
  'suggestions',
  'copilotEnabled',
  'copilotVaultSelection',
  'disabledInstalledItems',
  'parkedCodexPlugins',
  'pendingInstalledItemUninstalls',
  'nativeProviderAccounts',
  'globalApprovalRules',
  'accountProxyLocalRoutingStrategy',
  'terminalSettingsRevision',
  'appAdvisorBotMode',
] as const;

export const CONFIG_DOCUMENT_PROTECTED_KEYS = [
  ...CONFIG_DOCUMENT_REFUSED_KEYS,
  ...CONFIG_DOCUMENT_DROPPED_KEYS,
] as const;
export type ConfigDocumentProtectedKey =
  (typeof CONFIG_DOCUMENT_PROTECTED_KEYS)[number];

const keysAreBounded = (value: object): boolean => {
  const keys = Object.keys(value);
  return (
    keys.length <= CONFIG_DOCUMENT_MAX_KEYS &&
    keys.every((key) => ConfigDocumentKeySchema.safeParse(key).success)
  );
};

const PreferenceRecordSchema = z
  .object({})
  .catchall(CanopyJsonValueSchema)
  .refine(keysAreBounded, 'Preference keys are camelCase names.');

export const ConfigDocumentPatchSchema = PreferenceRecordSchema.refine(
  (patch) => Object.keys(patch).length > 0,
  'A patch changes at least one setting.',
);

export const ConfigDocumentLoadErrorSchema = z
  .object({
    timestamp: z.iso.datetime({ offset: true }),
    reason: z.enum(['read', 'parse', 'version']),
    backedUp: z.boolean(),
    restored: z.boolean(),
    code: z.string().min(1).max(64).optional(),
    expectedVersion: z.number().int().min(0).optional(),
    actualVersion: CanopyJsonValueSchema.optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type ConfigDocumentLoadError = z.output<
  typeof ConfigDocumentLoadErrorSchema
>;

export const ConfigDocumentGetParamsSchema = z.strictObject({});

const ConfigDocumentStateSchema = z
  .object({
    revision: ConfigDocumentRevisionSchema,
    value: PreferenceRecordSchema,
    stored: PreferenceRecordSchema.optional(),
    enforcedPaths: z.array(z.string()).max(CONFIG_DOCUMENT_MAX_KEYS),
    loadError: ConfigDocumentLoadErrorSchema.nullable(),
  })
  .catchall(CanopyJsonValueSchema);

export const CONFIG_STORED_USAGE_DATA_CHOICES = [
  'allowed',
  'denied',
  'unconfirmed',
  'denial-journal-unreadable',
] as const;
export type ConfigStoredUsageDataChoice =
  (typeof CONFIG_STORED_USAGE_DATA_CHOICES)[number];

export const ConfigStoredUsageDataSchema = z
  .object({})
  .catchall(z.enum(CONFIG_STORED_USAGE_DATA_CHOICES))
  .refine(keysAreBounded, 'Usage-data keys are camelCase names.');

export const ConfigLegacyClientLocalGetResultSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({ kind: z.literal('read'), values: PreferenceRecordSchema }),
    z.strictObject({ kind: z.literal('missing') }),
    z.strictObject({
      kind: z.literal('pending'),
      served: PreferenceRecordSchema,
    }),
  ],
);
export type ConfigLegacyClientLocalGetResult = z.output<
  typeof ConfigLegacyClientLocalGetResultSchema
>;

export const ConfigDocumentGetResultSchema = ConfigDocumentStateSchema.extend({
  storedUsageData: ConfigStoredUsageDataSchema.optional(),
  restoreHeld: z.literal(true).optional(),
  legacyClientLocal: ConfigLegacyClientLocalGetResultSchema.optional(),
});
export type ConfigDocumentGetResult = z.output<
  typeof ConfigDocumentGetResultSchema
>;

const KEYED_META = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});

const generationNumber = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const ConfigDocumentExpectedEnablementSchema = z.strictObject({
  generation: generationNumber,
  lastEnablementAwareGeneration: generationNumber.nullable(),
  existed: z.boolean(),
});
export type ConfigDocumentExpectedEnablement = z.output<
  typeof ConfigDocumentExpectedEnablementSchema
>;

const DOCUMENT_UPDATE_FIELDS = {
  patch: ConfigDocumentPatchSchema,
  expectedRevision: ConfigDocumentRevisionSchema.optional(),
  expectedEnablement: ConfigDocumentExpectedEnablementSchema.optional(),
  _meta: KEYED_META,
};

export const ConfigDocumentUpdateParamsSchema = z.strictObject(
  DOCUMENT_UPDATE_FIELDS,
);
export type ConfigDocumentUpdateParams = z.output<
  typeof ConfigDocumentUpdateParamsSchema
>;

export const ConfigDocumentUpdateResultSchema =
  ConfigDocumentStateSchema.extend({
    dropped: z.array(ConfigDocumentKeySchema).max(CONFIG_DOCUMENT_MAX_KEYS),
  });
export type ConfigDocumentUpdateResult = z.output<
  typeof ConfigDocumentUpdateResultSchema
>;

export const ConfigDocumentOwnerUpdateParamsSchema = z.strictObject(
  DOCUMENT_UPDATE_FIELDS,
);
export type ConfigDocumentOwnerUpdateParams = z.output<
  typeof ConfigDocumentOwnerUpdateParamsSchema
>;

export const ConfigDocumentOwnerUpdateResultSchema = ConfigDocumentStateSchema;

export const ConfigLegacyClientLocalGetParamsSchema = z.strictObject({});

export const ConfigLoadErrorAcknowledgeParamsSchema = z.strictObject({
  timestamp: z.iso.datetime({ offset: true }),
});

export const ConfigLoadErrorAcknowledgeResultSchema = z
  .object({
    acknowledged: z.boolean(),
    loadError: ConfigDocumentLoadErrorSchema.nullable(),
  })
  .catchall(CanopyJsonValueSchema);

const document = {
  plane: 'core',
  domain: 'config',
  version: 1,
  placement: 'core-only',
} as const;

const DOCUMENT_ERROR_CODES = [
  'core.config.invalidState',
  'core.config.revisionConflict',
  'core.config.enablementChainBroken',
] as const;

export const ConfigNotificationOfferMigrateParamsSchema = z.strictObject({
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type ConfigNotificationOfferMigrateParams = z.output<
  typeof ConfigNotificationOfferMigrateParamsSchema
>;

export const ConfigNotificationOfferMigrateResultSchema = z.strictObject({
  migrated: z.boolean(),
  document: ConfigDocumentGetResultSchema,
});
export type ConfigNotificationOfferMigrateResult = z.output<
  typeof ConfigNotificationOfferMigrateResultSchema
>;

export const CONFIG_DOCUMENT_WRITES_HELD_REASON = 'core.config.writesHeld';

export function isConfigDocumentWritesHeld(
  payload: CanopyErrorPayload,
): boolean {
  const { details } = payload;
  return (
    payload.kind === 'unavailable' &&
    payload.code === undefined &&
    (payload.retry.kind === 'same_request' ||
      payload.retry.kind === 'same_idempotency_key') &&
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    Reflect.get(details, 'reason') === CONFIG_DOCUMENT_WRITES_HELD_REASON
  );
}

export const CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.config.document.get': defineCanopyQuery({
      ...document,
      idempotency: 'inherent',
      requiredGrants: [CONFIG_GRANTS.read],
      params: ConfigDocumentGetParamsSchema,
      result: ConfigDocumentGetResultSchema,
      error: inherentOperationErrorSchema(['core.config.invalidState']),
    }),
    'core.config.legacyClientLocal.get': defineCanopyQuery({
      ...document,
      idempotency: 'inherent',
      requiredGrants: [CONFIG_GRANTS.read],
      params: ConfigLegacyClientLocalGetParamsSchema,
      result: ConfigLegacyClientLocalGetResultSchema,
      error: inherentOperationErrorSchema(['core.config.invalidState']),
    }),
  },
);

export const CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.config.document.update': defineCanopyInstruction({
      ...document,
      idempotency: 'keyed',
      requiredGrants: [CONFIG_GRANTS.documentWrite],
      params: ConfigDocumentUpdateParamsSchema,
      result: ConfigDocumentUpdateResultSchema,
      error: keyedOperationErrorSchema([
        ...DOCUMENT_ERROR_CODES,
        'core.config.protectedKey',
      ]),
    }),
    'core.config.document.ownerUpdate': defineCanopyInstruction({
      ...document,
      idempotency: 'keyed',
      requiredGrants: [CONFIG_GRANTS.documentOwn],
      params: ConfigDocumentOwnerUpdateParamsSchema,
      result: ConfigDocumentOwnerUpdateResultSchema,
      error: keyedOperationErrorSchema([
        ...DOCUMENT_ERROR_CODES,
        'core.config.protectedKey',
      ]),
    }),
    'core.config.loadError.acknowledge': defineCanopyInstruction({
      ...document,
      idempotency: 'inherent',
      requiredGrants: [CONFIG_GRANTS.documentOwn],
      params: ConfigLoadErrorAcknowledgeParamsSchema,
      result: ConfigLoadErrorAcknowledgeResultSchema,
      error: inherentOperationErrorSchema(['core.config.invalidState']),
    }),
    'core.config.document.migrateNotificationOffer': defineCanopyInstruction({
      ...document,
      idempotency: 'inherent',
      requiredGrants: [CONFIG_GRANTS.documentWrite],
      params: ConfigNotificationOfferMigrateParamsSchema,
      result: ConfigNotificationOfferMigrateResultSchema,
      error: inherentOperationErrorSchema(DOCUMENT_ERROR_CODES),
    }),
  });

export const CORE_CONFIG_EVENT_FAMILY = 'core.config';
export const CORE_CONFIG_COMMITTED_EVENT = 'core.config.committed';
export const CORE_CONFIG_INVALIDATED_EVENT = 'core.config.invalidated';

export const CORE_CONFIG_EVENT_NAMES = [
  CORE_CONFIG_COMMITTED_EVENT,
  CORE_CONFIG_INVALIDATED_EVENT,
] as const;

const commit = z.string().min(1).max(128);

export const CoreConfigCommittedPayloadSchema = z
  .object({
    commit,
    previousRevision: ConfigDocumentRevisionSchema,
    revision: ConfigDocumentRevisionSchema,
    keys: z.array(ConfigDocumentKeySchema).max(CONFIG_DOCUMENT_MAX_KEYS),
    publishedBy: z.string().min(1).max(512).optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CoreConfigCommittedPayload = z.output<
  typeof CoreConfigCommittedPayloadSchema
>;

export const CORE_CONFIG_INVALIDATION_REASONS = [
  'uncertain',
  'recovered',
] as const;

export const CoreConfigInvalidatedPayloadSchema = z
  .object({
    reason: z.enum(CORE_CONFIG_INVALIDATION_REASONS),
    commits: z.array(commit).max(1024).optional(),
    writesOpened: z.literal(true).optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CoreConfigInvalidatedPayload = z.output<
  typeof CoreConfigInvalidatedPayloadSchema
>;
