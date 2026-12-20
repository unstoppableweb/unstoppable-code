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

/*
 * CAN-3166: Daemon-hosted hook runs (`core.initiatedWork.hookRun.*`).
 *
 * Manual hook command runs execute as child processes inside `core-daemon`
 * rather than Electron main, streaming live `started`, `output` and `complete`
 * events over `core.initiatedWork.hookRun.events`. Because hook commands run
 * arbitrary user-configured shell scripts, these operations require dedicated
 * narrow grants (`core.initiatedWork.hookRun.read` and `.execute`) issued only
 * to the launching desktop's proven peer — never renderer windows, never
 * unleased connections, and never widened onto `core.initiatedWork.read`.
 */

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

/** Maximum line length carried in a live hook output frame (the log keeps whole lines). */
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

/**
 * An automatic firing the caller already admitted (CAN-9909 H1): the caller
 * decided its gates and occurrence and holds its `core.initiatedWork.run`
 * operation; the daemon only executes it. Sent only to a runtime that
 * advertises {@link CORE_HOOK_RUN_FIRING_REVISION} for `hookRun.start`.
 */
export const CoreHookRunFiringSchema = z.discriminatedUnion('invocation', [
  z.strictObject({
    invocation: z.literal('automatic'),
    /** The caller's accepted run operation; the run log names it. */
    operationId: ID,
    /** Whether the run carries the target's PR snapshot (and needs one). */
    pullRequest: z.boolean(),
  }),
  /**
   * A manual run (CAN-9913 H1b, revision 3): when the hook has a chat or
   * workflow action, the daemon records its `core.initiatedWork.run`
   * operation under the project's saved owner and asks the caller to launch
   * those actions under it. Sent only where revision 3 is advertised.
   */
  z.strictObject({
    invocation: z.literal('manual'),
    projectOwner: InitiatedWorkHookOriginContextSchema.shape.projectOwner,
  }),
]);
export type CoreHookRunFiring = z.output<typeof CoreHookRunFiringSchema>;

export const CoreHookRunStartParamsSchema = z.strictObject({
  /** Caller-assigned run identifier so the event stream can subscribe before start. */
  runId: RUN_ID.optional(),
  target: CoreHookRunTargetSchema,
  triggerName: z.string().min(1).max(512),
  /** Command timeout in seconds; null disables timeout; omitted uses default. */
  timeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(CORE_HOOK_RUN_TIMEOUT_MAX_SECONDS)
    .nullable()
    .optional(),
  /** Omitted for a manual run. */
  firing: CoreHookRunFiringSchema.optional(),
  /** Revision 4 (CAN-9913 H3a): return the command gate that ended the run. */
  gateOutcome: z.literal(true).optional(),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});
export type CoreHookRunStartParams = z.output<
  typeof CoreHookRunStartParamsSchema
>;

export const CoreHookRunStartResultSchema = z.strictObject({
  runId: RUN_ID.nullable(),
  result: CoreHookRunResultSchema,
  /** Only with `gateOutcome`: the chat if-command gate that ended the run. */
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
  /** Omit to stop all active runs for the worktree (or scoped by `repoId`). */
  hookKey: z.string().min(1).max(1_024).optional(),
  /** Scope teardown to active runs of one workspace repository when `hookKey` is omitted. */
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
  /** Run IDs currently live on the calling host so shared history does not classify them cancelled. */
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

/**
 * One run as the daemon's `hook_invocations` store keeps it (CAN-9909): the
 * snapshot plus the run's identity, how it was invoked and the
 * `core.initiatedWork.run` operation it belongs to. Electron main reads run
 * history only through this record since core-daemon became the store's sole
 * writer; it never opens the store itself.
 */
export const CoreHookRunRecordSchema = CoreHookRunSnapshotSchema.extend({
  runId: RUN_ID,
  invocation: z.enum(['automatic', 'manual']),
  operationId: ID.optional(),
  /** A `cancelled` run its command gate stopped on purpose, not a stop request. */
  stoppedBy: z.literal('commandGate').optional(),
});
export type CoreHookRunRecord = z.output<typeof CoreHookRunRecordSchema>;

/**
 * Selects records: `runId` reads one run, `operationId` the run started under
 * that operation, neither every kept run of the worktree. When both are set,
 * the run must match both. A lookup by `operationId` alone answers the status
 * as persisted (a run a crash left `running` stays `running`).
 */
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
  /** Scope events to one run; closes cleanly after its complete event. */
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

/** Portable shareable source shape carried in the optional installed-catalog snapshot. */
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

/**
 * Portable snapshot of installed skills and marketplaces (no host paths).
 * When omitted, the daemon reads `plugins-cache.json` and `skills/.skill-lock.json`
 * directly from its data root.
 */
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

/** The `hookRun.start` schema revision that accepts `firing` (CAN-9909 H1). */
export const CORE_HOOK_RUN_FIRING_REVISION = 2;

/** The `hookRun.start` schema revision that accepts a manual `firing` (CAN-9913 H1b). */
export const CORE_HOOK_RUN_MANUAL_FIRING_REVISION = 3;

/** The `hookRun.start` schema revision that accepts `gateOutcome` (CAN-9913 H3a). */
export const CORE_HOOK_RUN_GATE_OUTCOME_REVISION = 4;

/**
 * Advertised by the daemon hook runs module. An earlier daemon rejects
 * `firing` as an unknown param, so callers check this before sending it.
 */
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
      // 2: manual `firing` variant (CAN-9913 H1b).
      // 3: `gateOutcome` param and `gate` result (CAN-9913 H3a).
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
