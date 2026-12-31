import { z } from 'zod';

import {
  CanopyRequestMetadataSchema,
  CanopyWorkspaceScopeSchema,
} from '../../common';
import {
  CANOPY_NOT_ADMITTED_CODE,
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CanopyJsonValueSchema,
} from '../../errors';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  ONBOARDING_DISMISSAL_IDS,
  type OnboardingTipsState,
} from '../../../onboarding-tips';
import { PROFILE_ROLES } from '../../../plugin-catalog';
import { SUGGESTION_IDS, type SuggestionsState } from '../../../suggestions';
import { THINKING_LEVELS } from '../../../thinking';
import type { UsageDataPolicySnapshot } from '../../../usage-data';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';

export const CONFIG_GRANTS = {
  read: 'core.config.read',
  write: 'core.config.write',
  documentWrite: 'core.config.document.write',
  documentOwn: 'core.config.document.own',
} as const;

export const ConfigGetParamsSchema = z.strictObject({
  namespace: z.string().regex(/^[a-z][a-zA-Z0-9.-]{0,127}$/),
  scope: CanopyWorkspaceScopeSchema.optional(),
});

export const ConfigGetResultSchema = z
  .object({
    namespace: z.string(),
    scope: CanopyWorkspaceScopeSchema,
    revision: z.number().int().min(0),
    value: z.object({}).catchall(CanopyJsonValueSchema),
    enforcedPaths: z.array(z.string()),
  })
  .catchall(CanopyJsonValueSchema);

export type ConfigGetResult = z.output<typeof ConfigGetResultSchema>;

export const ConfigGetErrorSchema = inherentOperationErrorSchema([
  'core.config.invalidState',
  'core.config.revisionConflict',
  'core.config.notFound',
  CANOPY_NOT_ADMITTED_CODE,
]);

export const CONFIG_GIT_NAMESPACE = 'git';

export const ConfigGitValueSchema = z.strictObject({
  branchName: z.strictObject({
    instructions: z.string(),
    prefixMode: z.enum(['none', 'github', 'custom']),
    prefix: z.string().nullable(),
  }),
  pullRequest: z.strictObject({ instructions: z.string() }),
  commitMessage: z.strictObject({ instructions: z.string() }),
});
export type ConfigGitValue = z.output<typeof ConfigGitValueSchema>;

type MutuallyAssignable<
  Value extends State,
  State extends Reverse,
  Reverse = Value,
> = Value;

export const CONFIG_ONBOARDING_TIPS_NAMESPACE = 'onboardingTips';

export const ConfigOnboardingTipsValueSchema = z.strictObject({
  dismissed: z.partialRecord(z.enum(ONBOARDING_DISMISSAL_IDS), z.string()),
});
export type ConfigOnboardingTipsValue = MutuallyAssignable<
  z.output<typeof ConfigOnboardingTipsValueSchema>,
  OnboardingTipsState
>;

export const CONFIG_SUGGESTIONS_NAMESPACE = 'suggestions';

export const ConfigSuggestionsValueSchema = z.strictObject({
  enabled: z.boolean(),
  dismissed: z.partialRecord(z.enum(SUGGESTION_IDS), z.string()),
  lastCornerShownAt: z.string().optional(),
});
export type ConfigSuggestionsValue = MutuallyAssignable<
  z.output<typeof ConfigSuggestionsValueSchema>,
  SuggestionsState
>;

export const CORE_CONFIG_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.config.get': defineCanopyQuery({
    plane: 'core',
    domain: 'config',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CONFIG_GRANTS.read],
    params: ConfigGetParamsSchema,
    result: ConfigGetResultSchema,
    error: ConfigGetErrorSchema,
  }),
});

const MODEL = z.string().min(1).max(256);
const THINKING = z.enum(THINKING_LEVELS);
const DAYS = z.number().int().min(0);

export const ConfigAgentValueSchema = z.strictObject({
  claudeMaxTurns: z.number().int().min(1).nullable(),
  handoffSummaryModel: MODEL,
  handoffSummaryThinkingLevel: THINKING,
  managedDelegationMode: z.enum(['off', 'explicit-only', 'proactive']),
  managedDelegationMaxDepth: z.number().int().min(1),
});
export type ConfigAgentValue = z.output<typeof ConfigAgentValueSchema>;

export const ConfigMemoryValueSchema = z.strictObject({
  enabled: z.boolean(),
  model: MODEL,
  thinkingLevel: THINKING,
  modelSetByUser: z.boolean(),
});
export type ConfigMemoryValue = z.output<typeof ConfigMemoryValueSchema>;

export const ConfigLedgerValueSchema = z.strictObject({
  agentRecordingEnabled: z.boolean(),
});
export type ConfigLedgerValue = z.output<typeof ConfigLedgerValueSchema>;

export const ConfigProfileValueSchema = z.strictObject({
  role: z.enum(PROFILE_ROLES).nullable(),
  roleDetail: z.string().nullable(),
  skillSuggestionsEnabled: z.boolean(),
});
export type ConfigProfileValue = z.output<typeof ConfigProfileValueSchema>;

export const ConfigNavigationValueSchema = z.strictObject({
  mode: z.enum(['code', 'work']),
});
export type ConfigNavigationValue = z.output<
  typeof ConfigNavigationValueSchema
>;

export const ConfigAppAdvisorValueSchema = z.strictObject({
  archiveRetentionDays: DAYS.nullable(),
  autoArchiveDays: DAYS.min(1).nullable(),
});
export type ConfigAppAdvisorValue = z.output<
  typeof ConfigAppAdvisorValueSchema
>;

export const ConfigAccountProxyValueSchema = z.strictObject({
  routeClaude: z.boolean(),
  routeCodex: z.boolean(),
  keepChatOnOneAccount: z.boolean(),
});
export type ConfigAccountProxyValue = z.output<
  typeof ConfigAccountProxyValueSchema
>;

export const CONFIG_WRITABLE_NAMESPACES = [
  'agent',
  'memory',
  'ledger',
  'profile',
  'navigation',
  'appAdvisor',
  'accountProxy',
] as const;
export type ConfigWritableNamespace =
  (typeof CONFIG_WRITABLE_NAMESPACES)[number];

const nonEmpty = <T extends object>(patch: T): boolean =>
  Object.keys(patch).length > 0;
const PATCH_MESSAGE = 'A patch changes at least one setting.';

const UPDATE_FIELDS = {
  expectedRevision: z.number().int().min(0),
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: z.string().min(1).max(512),
  }),
};

export const ConfigUpdateParamsSchema = z.discriminatedUnion('namespace', [
  z.strictObject({
    namespace: z.literal('agent'),
    ...UPDATE_FIELDS,
    patch: ConfigAgentValueSchema.partial().refine(nonEmpty, PATCH_MESSAGE),
  }),
  z.strictObject({
    namespace: z.literal('memory'),
    ...UPDATE_FIELDS,
    patch: ConfigMemoryValueSchema.omit({ modelSetByUser: true })
      .partial()
      .refine(nonEmpty, PATCH_MESSAGE),
  }),
  z.strictObject({
    namespace: z.literal('ledger'),
    ...UPDATE_FIELDS,
    patch: ConfigLedgerValueSchema.partial().refine(nonEmpty, PATCH_MESSAGE),
  }),
  z.strictObject({
    namespace: z.literal('profile'),
    ...UPDATE_FIELDS,
    patch: z
      .strictObject({
        role: z.enum(PROFILE_ROLES),
        roleDetail: z.string(),
        skillSuggestionsEnabled: z.boolean(),
      })
      .partial()
      .refine(nonEmpty, PATCH_MESSAGE),
  }),
  z.strictObject({
    namespace: z.literal('navigation'),
    ...UPDATE_FIELDS,
    patch: ConfigNavigationValueSchema.partial().refine(
      nonEmpty,
      PATCH_MESSAGE,
    ),
  }),
  z.strictObject({
    namespace: z.literal('appAdvisor'),
    ...UPDATE_FIELDS,
    patch: ConfigAppAdvisorValueSchema.partial().refine(
      nonEmpty,
      PATCH_MESSAGE,
    ),
  }),
  z.strictObject({
    namespace: z.literal('accountProxy'),
    ...UPDATE_FIELDS,
    patch: ConfigAccountProxyValueSchema.partial().refine(
      nonEmpty,
      PATCH_MESSAGE,
    ),
  }),
]);
export type ConfigUpdateParams = z.output<typeof ConfigUpdateParamsSchema>;

export const ConfigUpdateResultSchema = ConfigGetResultSchema;

export const CORE_CONFIG_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.config.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CONFIG_GRANTS.write],
      params: ConfigUpdateParamsSchema,
      result: ConfigUpdateResultSchema,
      error: keyedOperationErrorSchema([
        'core.config.invalidState',
        'core.config.revisionConflict',
        'core.config.notFound',
        CANOPY_OUTCOME_UNKNOWN_CODE,
      ]),
    }),
  });

export const CORE_CONFIG_USAGE_DATA_POLICY_GRANTS = {
  read: 'core.config.usageDataPolicy.read',
} as const;

export const CORE_CONFIG_USAGE_DATA_POLICY_CHANGED_EVENT =
  'core.config.usageDataPolicy.changed';

export const ConfigUsageDataPolicyGetParamsSchema = z.strictObject({
  custodySignedOutConfirmed: z.boolean().optional(),
});
export type ConfigUsageDataPolicyGetParams = z.output<
  typeof ConfigUsageDataPolicyGetParamsSchema
>;

export const ConfigUsageDataPreferencesSchema = z.object({
  productAnalytics: z.boolean(),
  sessionReplay: z.boolean(),
  errorReports: z.boolean(),
  activeUseSignal: z.boolean(),
  featureFlagIdentity: z.boolean(),
  skillSafetyCheck: z.boolean(),
});

export const ConfigUsageDataProhibitionSourceSchema = z.object({
  organizationName: z.string().nullable(),
  preferencesUnreadable: z.literal(true).optional(),
});

export const ConfigUsageDataProhibitedBySchema = z.object({
  productAnalytics: ConfigUsageDataProhibitionSourceSchema.optional(),
  sessionReplay: ConfigUsageDataProhibitionSourceSchema.optional(),
  errorReports: ConfigUsageDataProhibitionSourceSchema.optional(),
  activeUseSignal: ConfigUsageDataProhibitionSourceSchema.optional(),
  featureFlagIdentity: ConfigUsageDataProhibitionSourceSchema.optional(),
});

export const ConfigUsageDataPolicyGetResultSchema = z.object({
  preferences: ConfigUsageDataPreferencesSchema,
  effective: ConfigUsageDataPreferencesSchema,
  prohibitedBy: ConfigUsageDataProhibitedBySchema,
  consentPending: z.literal(true).optional(),
});

export type ConfigUsageDataPolicyGetResult = MutuallyAssignable<
  z.output<typeof ConfigUsageDataPolicyGetResultSchema>,
  UsageDataPolicySnapshot
>;

export const ConfigUsageDataPolicyGetErrorSchema = inherentOperationErrorSchema(
  [CANOPY_NOT_ADMITTED_CODE],
);

export const CORE_CONFIG_USAGE_DATA_POLICY_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.config.usageDataPolicy.get': defineCanopyQuery({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_USAGE_DATA_POLICY_GRANTS.read],
      params: ConfigUsageDataPolicyGetParamsSchema,
      result: ConfigUsageDataPolicyGetResultSchema,
      error: ConfigUsageDataPolicyGetErrorSchema,
    }),
  });
