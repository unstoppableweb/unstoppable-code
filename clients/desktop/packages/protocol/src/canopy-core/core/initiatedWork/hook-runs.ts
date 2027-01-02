import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { InitiatedWorkHookOriginContextSchema } from './runs';
import { CoreHookActionSchema } from './sources';

export const CORE_HOOK_RUN_GRANTS = {
  read: 'core.initiatedWork.hookRun.read',
  execute: 'core.initiatedWork.hookRun.execute',
} as const;

export const CORE_HOOK_RUN_ERROR_CODES = [
  'core.initiatedWork.hookRun.invalidTarget',
  'core.initiatedWork.hookRun.notFound',
  'core.initiatedWork.hookRun.noActivePr',
  'core.initiatedWork.hookRun.hostActionRequired',
  'core.initiatedWork.hookRun.readOnlyScope',
  'core.initiatedWork.hookRun.unavailable',
] as const;
export type CoreHookRunErrorCode = (typeof CORE_HOOK_RUN_ERROR_CODES)[number];

const ID = z.string().min(1).max(512);
const RUN_ID = z.string().min(1).max(128);
const SHORT_TEXT = z.string().max(1_024);

export const CORE_HOOK_RUN_OUTPUT_LINE_MAX_LENGTH = 8_192;
export const CORE_HOOK_RUN_OUTPUT_MAX_LINES = 500;
export const CORE_HOOK_RUN_LIST_MAX_LINES = 5_000;
export const CORE_HOOK_RUN_TIMEOUT_MAX_SECONDS = 86_400;

export const CoreHookRunTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('project'),
    workspaceId: ID,
    worktreeId: ID,
  }),
  z.strictObject({
    kind: z.literal('workspace-root'),
    workspaceId: ID,
    worktreeId: ID,
  }),
  z.strictObject({
    kind: z.literal('workspace-repo'),
    workspaceId: ID,
    worktreeId: ID,
    repoId: ID,
  }),
]);
export type CoreHookRunTarget = z.output<typeof CoreHookRunTargetSchema>;

export const CoreHookDescriptorSchema = z.strictObject({
  hookKey: z.string().min(1).max(1_024),
  triggerName: z.string().min(1).max(512),
  label: z.string().max(1_024),
  actions: z.array(CoreHookActionSchema),
  target: z.enum(['project', 'workspace-root', 'workspace-repo']),
  repoId: ID.optional(),
  repoName: SHORT_TEXT.optional(),
});
export type CoreHookDescriptor = z.output<typeof CoreHookDescriptorSchema>;

export const CoreHookRunResultSchema = z.strictObject({
  success: z.boolean(),
  stopped: z.boolean().optional(),
  exitCode: z.int().nullable(),
  output: z.string(),
  timedOut: z.boolean(),
  durationMs: z.number().min(0),
});
export type CoreHookRunResult = z.output<typeof CoreHookRunResultSchema>;

export const CoreHookRunSnapshotSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  hook: CoreHookDescriptorSchema,
  status: z.enum(['running', 'success', 'failed', 'cancelled']),
  outputLines: z.array(z.string()),
  exitCode: z.int().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number().min(0),
  startedAt: z.string(),
  completedAt: z.string().optional(),
  activeActionIndex: z.int().min(0).optional(),
});
export type CoreHookRunSnapshot = z.output<typeof CoreHookRunSnapshotSchema>;

export const CoreHookRunFiringSchema = z.discriminatedUnion('invocation', [
  z.strictObject({
    invocation: z.literal('automatic'),
    operationId: ID,
    pullRequest: z.boolean(),
  }),
  z.strictObject({
    invocation: z.literal('manual'),
    projectOwner: InitiatedWorkHookOriginContextSchema.shape.projectOwner,
  }),
]);
export type CoreHookRunFiring = z.output<typeof CoreHookRunFiringSchema>;

export const CoreHookRunStartParamsSchema = z.strictObject({
  runId: RUN_ID.optional(),
  target: CoreHookRunTargetSchema,
  triggerName: z.string().min(1).max(512),
  timeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(CORE_HOOK_RUN_TIMEOUT_MAX_SECONDS)
    .nullable()
    .optional(),
  firing: CoreHookRunFiringSchema.optional(),
  gateOutcome: z.literal(true).optional(),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});
export type CoreHookRunStartParams = z.output<
  typeof CoreHookRunStartParamsSchema
>;

export const CoreHookRunStartResultSchema = z.strictObject({
  runId: RUN_ID.nullable(),
  result: CoreHookRunResultSchema,
  gate: z
    .strictObject({
      actionIndex: z.int().min(0).max(10_000),
      decision: z.enum(['skipped', 'failed', 'cancelled']),
      message: z.string().min(1).max(4_096).optional(),
    })
    .optional(),
});
export type CoreHookRunStartResult = z.output<
  typeof CoreHookRunStartResultSchema
>;

export const CoreHookRunStopParamsSchema = z.strictObject({
  workspaceId: ID,
  worktreeId: ID,
  hookKey: z.string().min(1).max(1_024).optional(),
  repoId: ID.optional(),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});
export type CoreHookRunStopParams = z.output<
  typeof CoreHookRunStopParamsSchema
>;

export const CoreHookRunStopResultSchema = z.strictObject({
  result: CoreHookRunResultSchema.nullable(),
});
export type CoreHookRunStopResult = z.output<
  typeof CoreHookRunStopResultSchema
>;

export const CoreHookRunListParamsSchema = z.strictObject({
  workspaceId: ID,
  worktreeId: ID,
  maxLines: z
    .number()
    .int()
    .min(0)
    .max(CORE_HOOK_RUN_LIST_MAX_LINES)
    .optional(),
  liveRunIds: z.array(RUN_ID).max(200).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreHookRunListParams = z.output<
  typeof CoreHookRunListParamsSchema
>;

export const CoreHookRunListResultSchema = z.strictObject({
  runs: z.array(CoreHookRunSnapshotSchema),
});
export type CoreHookRunListResult = z.output<
  typeof CoreHookRunListResultSchema
>;

export const CoreHookRunRecordSchema = CoreHookRunSnapshotSchema.extend({
  runId: RUN_ID,
  invocation: z.enum(['automatic', 'manual']),
  operationId: ID.optional(),
  stoppedBy: z.literal('commandGate').optional(),
});
export type CoreHookRunRecord = z.output<typeof CoreHookRunRecordSchema>;

export const CoreHookRunHistoryParamsSchema = z.strictObject({
  workspaceId: ID,
  worktreeId: ID,
  runId: RUN_ID.optional(),
  operationId: ID.optional(),
  maxLines: z
    .number()
    .int()
    .min(0)
    .max(CORE_HOOK_RUN_LIST_MAX_LINES)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreHookRunHistoryParams = z.output<
  typeof CoreHookRunHistoryParamsSchema
>;

export const CoreHookRunHistoryResultSchema = z.strictObject({
  runs: z.array(CoreHookRunRecordSchema),
});
export type CoreHookRunHistoryResult = z.output<
  typeof CoreHookRunHistoryResultSchema
>;

export const CoreHookRunEventsParamsSchema = z.strictObject({
  workspaceId: ID,
  worktreeId: ID,
  runId: RUN_ID.optional(),
  cursor: z.null().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreHookRunEventsParams = z.output<
  typeof CoreHookRunEventsParamsSchema
>;

export const CoreHookRunEventsOpenResultSchema = z.strictObject({
  subscriptionId: ID,
  acceptedCursor: z.null(),
});

export const CoreHookRunEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('started'),
    runId: RUN_ID,
    projectId: ID,
    worktreeId: ID,
    hook: CoreHookDescriptorSchema,
  }),
  z.strictObject({
    kind: z.literal('output'),
    runId: RUN_ID,
    projectId: ID,
    worktreeId: ID,
    hook: CoreHookDescriptorSchema,
    lines: z
      .array(z.string().max(CORE_HOOK_RUN_OUTPUT_LINE_MAX_LENGTH))
      .min(1)
      .max(CORE_HOOK_RUN_OUTPUT_MAX_LINES),
    activeActionIndex: z.int().min(0).optional(),
  }),
  z.strictObject({
    kind: z.literal('complete'),
    runId: RUN_ID,
    projectId: ID,
    worktreeId: ID,
    hook: CoreHookDescriptorSchema,
    result: CoreHookRunResultSchema,
  }),
]);
export type CoreHookRunEvent = z.output<typeof CoreHookRunEventSchema>;

const CoreHookRunQueryErrorSchema = inherentOperationErrorSchema(
  CORE_HOOK_RUN_ERROR_CODES,
);
const CoreHookRunInstructionErrorSchema = keyedOperationErrorSchema(
  CORE_HOOK_RUN_ERROR_CODES,
);

export const CoreHookRunEventsEndSchema = CanopyStreamEndSchema.extend({
  error: CoreHookRunQueryErrorSchema.nullable(),
});

export const CoreHookShareableSourceSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('github'),
    repo: SHORT_TEXT,
  }),
  z.strictObject({
    type: z.literal('builtin'),
    id: SHORT_TEXT,
  }),
]);
export type CoreHookShareableSource = z.output<
  typeof CoreHookShareableSourceSchema
>;

export const CoreHookInstalledSkillSummarySchema = z.strictObject({
  name: SHORT_TEXT,
  sourceId: SHORT_TEXT,
  shareableSource: CoreHookShareableSourceSchema.optional(),
});
export type CoreHookInstalledSkillSummary = z.output<
  typeof CoreHookInstalledSkillSummarySchema
>;

export const CoreHookInstalledMarketplacePluginSummarySchema = z.strictObject({
  name: SHORT_TEXT,
  externalSource: z.boolean().optional(),
  cacheExists: z.boolean().optional(),
  hasCodexFacet: z.boolean().optional(),
  hasNativeCodexFacet: z.boolean().optional(),
});
export type CoreHookInstalledMarketplacePluginSummary = z.output<
  typeof CoreHookInstalledMarketplacePluginSummarySchema
>;

export const CoreHookInstalledMarketplaceSummarySchema = z.strictObject({
  id: SHORT_TEXT,
  builtIn: z.boolean().optional(),
  sourceUrl: z.string().max(2_048),
  plugins: z.array(CoreHookInstalledMarketplacePluginSummarySchema).max(500),
});
export type CoreHookInstalledMarketplaceSummary = z.output<
  typeof CoreHookInstalledMarketplaceSummarySchema
>;

export const CoreHookInstalledCatalogSummarySchema = z.strictObject({
  skills: z.array(CoreHookInstalledSkillSummarySchema).max(1_000),
  marketplaces: z.array(CoreHookInstalledMarketplaceSummarySchema).max(200),
});
export type CoreHookInstalledCatalogSummary = z.output<
  typeof CoreHookInstalledCatalogSummarySchema
>;

export const CoreHookChatPluginDependencyUsageSchema = z.strictObject({
  triggerName: z.string().min(1).max(512),
  scope: z.enum(['project', 'workspace-root', 'workspace-repo']),
  repoId: ID.optional(),
  repoName: SHORT_TEXT.optional(),
});
export type CoreHookChatPluginDependencyUsage = z.output<
  typeof CoreHookChatPluginDependencyUsageSchema
>;

export const CoreHookChatPluginDependencyInstallSpecSchema =
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('skill'),
      repo: SHORT_TEXT,
      skillName: SHORT_TEXT,
    }),
    z.strictObject({
      kind: z.literal('plugin'),
      repo: SHORT_TEXT,
      pluginName: SHORT_TEXT,
    }),
  ]);
export type CoreHookChatPluginDependencyInstallSpec = z.output<
  typeof CoreHookChatPluginDependencyInstallSpecSchema
>;

export const CoreHookChatPluginDependencyItemSchema = z.strictObject({
  key: z.string().min(1).max(1_024),
  kind: z.enum(['skill', 'plugin']),
  displayName: SHORT_TEXT,
  displayDescription: SHORT_TEXT,
  displaySource: SHORT_TEXT,
  installState: z.enum(['installable', 'unavailable']),
  installSpec: CoreHookChatPluginDependencyInstallSpecSchema.optional(),
  usedBy: z.array(CoreHookChatPluginDependencyUsageSchema),
});
export type CoreHookChatPluginDependencyItem = z.output<
  typeof CoreHookChatPluginDependencyItemSchema
>;

export const CoreHookInspectChatPluginDependenciesParamsSchema = z.strictObject(
  {
    workspaceId: ID,
    worktreeId: ID,
    installedCatalog: CoreHookInstalledCatalogSummarySchema.optional(),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  },
);
export type CoreHookInspectChatPluginDependenciesParams = z.output<
  typeof CoreHookInspectChatPluginDependenciesParamsSchema
>;

export const CoreHookInspectChatPluginDependenciesResultSchema = z.strictObject(
  {
    items: z.array(CoreHookChatPluginDependencyItemSchema),
  },
);
export type CoreHookInspectChatPluginDependenciesResult = z.output<
  typeof CoreHookInspectChatPluginDependenciesResultSchema
>;

export const CORE_HOOK_RUN_FIRING_REVISION = 2;

export const CORE_HOOK_RUN_MANUAL_FIRING_REVISION = 3;

export const CORE_HOOK_RUN_GATE_OUTCOME_REVISION = 4;

export const CORE_HOOK_RUN_SCHEMA_REVISIONS: Readonly<Record<string, number>> =
  {
    'core.initiatedWork.hookRun.start': CORE_HOOK_RUN_GATE_OUTCOME_REVISION,
  };

const BASE = {
  plane: 'core',
  domain: 'initiatedWork',
  version: 1,
  placement: 'core-only',
} as const;

export const CORE_HOOK_RUN_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.initiatedWork.hookRun.list': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_HOOK_RUN_GRANTS.read],
      params: CoreHookRunListParamsSchema,
      result: CoreHookRunListResultSchema,
      error: CoreHookRunQueryErrorSchema,
    }),
    'core.initiatedWork.hookRun.history': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_HOOK_RUN_GRANTS.read],
      params: CoreHookRunHistoryParamsSchema,
      result: CoreHookRunHistoryResultSchema,
      error: CoreHookRunQueryErrorSchema,
    }),
    'core.initiatedWork.hookRun.inspectChatPluginDependencies':
      defineCanopyQuery({
        ...BASE,
        idempotency: 'inherent',
        requiredGrants: [CORE_HOOK_RUN_GRANTS.read],
        params: CoreHookInspectChatPluginDependenciesParamsSchema,
        result: CoreHookInspectChatPluginDependenciesResultSchema,
        error: CoreHookRunQueryErrorSchema,
      }),
  },
);

export const CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.initiatedWork.hookRun.start': defineCanopyInstruction({
      ...BASE,
      version: 3,
      idempotency: 'keyed',
      requiredGrants: [CORE_HOOK_RUN_GRANTS.execute],
      params: CoreHookRunStartParamsSchema,
      result: CoreHookRunStartResultSchema,
      error: CoreHookRunInstructionErrorSchema,
    }),
    'core.initiatedWork.hookRun.stop': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [CORE_HOOK_RUN_GRANTS.execute],
      params: CoreHookRunStopParamsSchema,
      result: CoreHookRunStopResultSchema,
      error: CoreHookRunInstructionErrorSchema,
    }),
  });

export const CORE_HOOK_RUN_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.initiatedWork.hookRun.events': defineCanopyStream({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_HOOK_RUN_GRANTS.read],
      params: CoreHookRunEventsParamsSchema,
      openResult: CoreHookRunEventsOpenResultSchema,
      item: CoreHookRunEventSchema,
      end: CoreHookRunEventsEndSchema,
      error: CoreHookRunQueryErrorSchema,
    }),
  },
);
