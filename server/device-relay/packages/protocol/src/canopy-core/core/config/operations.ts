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
  /** `core.config.document.update`: open to interface principals; the core runs the save rules. */
  documentWrite: 'core.config.document.write',
  /** The owner path: `core.config.document.ownerUpdate` and `core.config.loadError.acknowledge`. */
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
    /**
     * An opaque tag: an equal revision means the same document. Compare it
     * for equality only, never order by it.
     */
    revision: z.number().int().min(0),
    value: z.object({}).catchall(CanopyJsonValueSchema),
    enforcedPaths: z.array(z.string()),
  })
  .catchall(CanopyJsonValueSchema);

export type ConfigGetResult = z.output<typeof ConfigGetResultSchema>;

// A stopping daemon refuses with `core.runtime.notAdmitted`: nothing was read.
export const ConfigGetErrorSchema = inherentOperationErrorSchema([
  'core.config.invalidState',
  'core.config.revisionConflict',
  'core.config.notFound',
  CANOPY_NOT_ADMITTED_CODE,
]);

/** The read-only Git preferences namespace a desktop core serves (CAN-5992). */
export const CONFIG_GIT_NAMESPACE = 'git';

/** `value` of the `git` namespace: the effective branch, PR and commit settings. */
export const ConfigGitValueSchema = z.strictObject({
  branchName: z.strictObject({
    instructions: z.string(),
    prefixMode: z.enum(['none', 'github', 'custom']),
    /** The resolved prefix with its trailing slash, or null when none applies. */
    prefix: z.string().nullable(),
  }),
  pullRequest: z.strictObject({ instructions: z.string() }),
  commitMessage: z.strictObject({ instructions: z.string() }),
});
export type ConfigGitValue = z.output<typeof ConfigGitValueSchema>;

/**
 * A schema's output that must stay assignable to and from the shared state
 * type it carries, so neither definition drifts from the other.
 */
type MutuallyAssignable<
  Value extends State,
  State extends Reverse,
  Reverse = Value,
> = Value;

/**
 * The read-only onboarding tips namespace a desktop core serves (CAN-7434):
 * only the shared dismissals, so a controller can read them without the rest
 * of the preferences. Written through `preferences:update-onboarding-tips`.
 */
export const CONFIG_ONBOARDING_TIPS_NAMESPACE = 'onboardingTips';

/** `value` of the `onboardingTips` namespace: when each dismissed tip was dismissed. */
export const ConfigOnboardingTipsValueSchema = z.strictObject({
  dismissed: z.partialRecord(z.enum(ONBOARDING_DISMISSAL_IDS), z.string()),
});
export type ConfigOnboardingTipsValue = MutuallyAssignable<
  z.output<typeof ConfigOnboardingTipsValueSchema>,
  OnboardingTipsState
>;

/**
 * The read-only suggestions namespace a desktop core serves (CAN-7434): the
 * master switch, the dismissals and the corner cap's last stamp. Written
 * through `preferences:update-suggestions`.
 */
export const CONFIG_SUGGESTIONS_NAMESPACE = 'suggestions';

/** `value` of the `suggestions` namespace. */
export const ConfigSuggestionsValueSchema = z.strictObject({
  enabled: z.boolean(),
  dismissed: z.partialRecord(z.enum(SUGGESTION_IDS), z.string()),
  /** Absent until a corner suggestion has shown. */
  lastCornerShownAt: z.string().optional(),
});
export type ConfigSuggestionsValue = MutuallyAssignable<
  z.output<typeof ConfigSuggestionsValueSchema>,
  SuggestionsState
>;

/** Config reads; outside `CORE_QUERY_DEFINITIONS` for the same reason as the catalog's. */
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

/*
 * The writable namespaces a desktop core serves (CAN-6004). Each is a fixed
 * set of settings with a strict schema; nothing outside them can be written.
 * Values a host bounds further (a model it offers, a maximum it allows) are
 * checked by the host.
 */

const MODEL = z.string().min(1).max(256);
const THINKING = z.enum(THINKING_LEVELS);
const DAYS = z.number().int().min(0);

/** Claude turns, the handoff summary model and managed delegation. */
export const ConfigAgentValueSchema = z.strictObject({
  /** null: no cap. */
  claudeMaxTurns: z.number().int().min(1).nullable(),
  handoffSummaryModel: MODEL,
  handoffSummaryThinkingLevel: THINKING,
  managedDelegationMode: z.enum(['off', 'explicit-only', 'proactive']),
  managedDelegationMaxDepth: z.number().int().min(1),
});
export type ConfigAgentValue = z.output<typeof ConfigAgentValueSchema>;

/** Local memory: whether it records, and the model that maintains it. */
export const ConfigMemoryValueSchema = z.strictObject({
  enabled: z.boolean(),
  model: MODEL,
  thinkingLevel: THINKING,
  /** Whether a person chose the model rather than the default. */
  modelSetByUser: z.boolean(),
});
export type ConfigMemoryValue = z.output<typeof ConfigMemoryValueSchema>;

/** The Feed: whether agents' work is recorded. */
export const ConfigLedgerValueSchema = z.strictObject({
  agentRecordingEnabled: z.boolean(),
});
export type ConfigLedgerValue = z.output<typeof ConfigLedgerValueSchema>;

/** The person's role and the skill suggestions it drives. */
export const ConfigProfileValueSchema = z.strictObject({
  role: z.enum(PROFILE_ROLES).nullable(),
  /** Only for the role `other`. */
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

/** How long archived App Advisor chats are kept, and when chats archive. */
export const ConfigAppAdvisorValueSchema = z.strictObject({
  /** null: the default. */
  archiveRetentionDays: DAYS.nullable(),
  /** null: never. */
  autoArchiveDays: DAYS.min(1).nullable(),
});
export type ConfigAppAdvisorValue = z.output<
  typeof ConfigAppAdvisorValueSchema
>;

/** Which providers' traffic the account proxy routes. */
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
  /** The revision `core.config.get` returned for this namespace. */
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
        /** For `other` only; omitted keeps the stored text, '' clears it. */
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

/** Config writes; desktop-only, like the reads. */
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

/**
 * Local-only desktop peer grant for `core.config.usageDataPolicy.get`
 * (CAN-9905). Granted only to the launching desktop's proven peer, never to
 * renderer windows, ordinary peers, or remote callers.
 */
export const CORE_CONFIG_USAGE_DATA_POLICY_GRANTS = {
  read: 'core.config.usageDataPolicy.read',
} as const;

/**
 * Invalidation event published on the `core.config` event family when a
 * daemon-side input to `core.config.usageDataPolicy.get` changes outside
 * `preferences.json` (cloud-account custody or workspace context). Carries no
 * secrets or policy values; subscribers re-read `core.config.usageDataPolicy.get`.
 */
export const CORE_CONFIG_USAGE_DATA_POLICY_CHANGED_EVENT =
  'core.config.usageDataPolicy.changed';

export const ConfigUsageDataPolicyGetParamsSchema = z.strictObject({
  /**
   * Confirmation from the launching desktop peer that cloud-account custody
   * reconciliation observed empty daemon custody while the desktop account
   * store is signed out. Accepted for compatibility only: missing or
   * `inactive` custody already serves the default policy, and the flag never
   * overrides `active` or `unavailable` custody.
   */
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

/** Daemon-only effective usage-data policy read (CAN-9905). */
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
