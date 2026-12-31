import { z } from 'zod';
import {
  MAX_TELEMETRY_BODY_BYTES,
  MAX_TELEMETRY_CLIENT_ID_LENGTH,
  MAX_TELEMETRY_CONTENT_HASH_LENGTH,
  MAX_TELEMETRY_LABEL_LENGTH,
  MAX_TELEMETRY_NAME_LENGTH,
  MAX_TELEMETRY_PIPELINE_RUNS_PER_WORKTREE,
  MAX_TELEMETRY_PLANS_PER_WORKTREE,
  MAX_TELEMETRY_PR_URL_LENGTH,
  MAX_TELEMETRY_PULL_REQUESTS_PER_WORKTREE,
  MAX_TELEMETRY_REVIEW_STATUS_LENGTH,
  MAX_TELEMETRY_SUMMARY_BYTES,
  PIPELINE_RUN_STATUSES,
  PR_CHECK_STATUSES,
  PR_REVIEW_STATUSES,
  PR_STATES,
  TELEMETRY_ATTENTION_REASONS,
  TELEMETRY_ATTENTION_STATES,
  TELEMETRY_CHAT_MODES,
  TELEMETRY_EVENT_TYPES,
  TELEMETRY_PROVIDERS,
  TELEMETRY_TURN_STATUSES,
  type TelemetryToolCategory,
} from '../../../telemetry';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

/**
 * Local-only desktop grant for `core.config.telemetrySync.*` (CAN-9905).
 * Issued only to the launching desktop's proven peer, never to ordinary
 * same-user peers, renderer windows, or remote clients.
 */
export const CORE_CONFIG_TELEMETRY_SYNC_GRANTS = {
  access: 'core.config.telemetrySync.access',
} as const;

export const CORE_CONFIG_TELEMETRY_SYNC_OPERATIONS = [
  'core.config.telemetrySync.status.get',
  'core.config.telemetrySync.syncNow',
  'core.config.telemetrySync.activity.record',
  'core.config.telemetrySync.worktree.flush',
  'core.config.telemetrySync.worktree.refreshMetadata',
  'core.config.telemetrySync.worktree.drainForDeletion',
  'core.config.telemetrySync.attention.record',
  'core.config.telemetrySync.preferences.refresh',
  'core.config.telemetrySync.session.ingestForShare',
  'core.config.telemetrySync.session.shareEligibility',
  'core.config.telemetrySync.ingest.event',
  'core.config.telemetrySync.reconcile.getState',
  'core.config.telemetrySync.reconcile.enqueue',
  'core.config.telemetrySync.status.events',
] as const;

const ID_STRING = z.string().min(1).max(256);
const ISO_TIMESTAMP = z.string().min(1).max(64);

export const TelemetrySyncPausedReasonSchema = z.enum(['queue-stalled']);

export const TelemetrySyncStatusSchema = z.strictObject({
  isSyncing: z.boolean(),
  pendingCount: z.number().int().nonnegative(),
  sharingActive: z.boolean(),
  lastSyncedAt: ISO_TIMESTAMP.nullable(),
  lastErrorAt: ISO_TIMESTAMP.nullable(),
  lastError: z.enum(['upload-failed']).nullable(),
  pausedReason: TelemetrySyncPausedReasonSchema.nullable().optional(),
});

export type CoreConfigTelemetrySyncStatus = z.output<
  typeof TelemetrySyncStatusSchema
>;

export const TelemetrySharingVisibilitySchema = z.enum([
  'off',
  'private',
  'team',
  'organization',
]);

export const TelemetrySummariesSharingSchema = z.strictObject({
  visibility: TelemetrySharingVisibilitySchema,
  prohibited: z.boolean(),
});

export type CoreConfigTelemetrySummariesSharing = z.output<
  typeof TelemetrySummariesSharingSchema
>;

export const CoreConfigTelemetrySyncStatusSnapshotSchema = z.strictObject({
  status: TelemetrySyncStatusSchema,
  summariesSharing: TelemetrySummariesSharingSchema,
});

export type CoreConfigTelemetrySyncStatusSnapshot = z.output<
  typeof CoreConfigTelemetrySyncStatusSnapshotSchema
>;

const TelemetryTokenTotalsSchema = z.strictObject({
  input: z.number().finite().nonnegative(),
  output: z.number().finite().nonnegative(),
  cacheReadInput: z.number().finite().nonnegative(),
  cacheCreationInput: z.number().finite().nonnegative(),
});

const TelemetryObservedCostSchema = z.strictObject({
  status: z.enum(['priced', 'partially_priced', 'unpriced']),
  reason: z.string().max(256),
  tokenUsd: z.number().finite().nonnegative().optional(),
  nonTokenUsd: z.number().finite().nonnegative().optional(),
  pricingBasis: z.string().max(128).optional(),
  contextTier: z.string().max(128).optional(),
  canonicalServiceTier: z.string().max(128).optional(),
});

const ModelRoutingSavingsSchema = z.strictObject({
  status: z.enum([
    'computed',
    'default_unavailable',
    'unpriced_model',
    'incomplete_usage',
    'incomparable_basis',
    'unresolved_routing_cost',
  ]),
  pricingRevision: z.string().max(128).optional(),
  selectedCostBasis: z.enum(['gateway_actual', 'api_equivalent']).optional(),
  benchmarkEstimatedExecutionCostUsd: z.number().finite().optional(),
  selectedExecutionCostUsd: z.number().finite().optional(),
  actualWithAutoCostUsd: z.number().finite().optional(),
  netEstimatedSavingsUsd: z.number().finite().optional(),
});

const ModelRoutingAttributionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  selectionMode: z.literal('auto'),
  outcome: z.enum(['selected', 'fallback']),
  executionLane: z.enum(['provider_subscription', 'ai_credits']),
  benchmarkModelId: z.string().max(128).optional(),
  selectedModelId: z.string().max(128),
  routingCostUsd: z.number().finite().nonnegative().optional(),
  routingCredits: z.number().finite().nonnegative().optional(),
  cacheMissContextTokens: z.number().int().nonnegative().optional(),
  savings: ModelRoutingSavingsSchema.optional(),
});

const optionalToolCount = z.number().int().nonnegative().optional();

const TelemetryToolCountMapSchema = z.strictObject({
  thinking: optionalToolCount,
  bash: optionalToolCount,
  read: optionalToolCount,
  readLines: optionalToolCount,
  writeEdit: optionalToolCount,
  plan: optionalToolCount,
  fileEdit: optionalToolCount,
  fileAdd: optionalToolCount,
  fileDelete: optionalToolCount,
  search: optionalToolCount,
  grep: optionalToolCount,
  web: optionalToolCount,
  agent: optionalToolCount,
  workflow: optionalToolCount,
  tasks: optionalToolCount,
  taskStop: optionalToolCount,
  skills: optionalToolCount,
  monitor: optionalToolCount,
  claude: optionalToolCount,
  scheduleWakeup: optionalToolCount,
  askUser: optionalToolCount,
  scriptOutput: optionalToolCount,
  watcher: optionalToolCount,
  canopy: optionalToolCount,
  graph: optionalToolCount,
  appAdvisor: optionalToolCount,
  pipelineEditor: optionalToolCount,
  mcp: optionalToolCount,
  other: optionalToolCount,
} satisfies Record<TelemetryToolCategory, typeof optionalToolCount>);

const AgentTurnSourceSchema = z.enum(['person', 'agent', 'continuation']);

export const TelemetryTurnWirePayloadSchema = z.strictObject({
  clientTurnId: z.string().min(1).max(MAX_TELEMETRY_CLIENT_ID_LENGTH),
  eventType: z.enum(TELEMETRY_EVENT_TYPES),
  status: z.enum(TELEMETRY_TURN_STATUSES),
  provider: z.enum(TELEMETRY_PROVIDERS),
  chatMode: z.enum(TELEMETRY_CHAT_MODES).optional(),
  label: z.string().max(MAX_TELEMETRY_LABEL_LENGTH),
  model: z.string().max(MAX_TELEMETRY_NAME_LENGTH).optional(),
  startedAt: ISO_TIMESTAMP,
  completedAt: ISO_TIMESTAMP.optional(),
  durationMs: z.number().finite().nonnegative().optional(),
  tokens: TelemetryTokenTotalsSchema.optional(),
  totalCostUsd: z.number().finite().nonnegative().optional(),
  observedCost: TelemetryObservedCostSchema.optional(),
  modelRouting: ModelRoutingAttributionSchema.optional(),
  messageCount: z.number().int().nonnegative().optional(),
  assistantMessageCount: z.number().int().nonnegative().optional(),
  toolUseCount: z.number().int().nonnegative().optional(),
  subAgentCount: z.number().int().nonnegative().optional(),
  toolCounts: TelemetryToolCountMapSchema.optional(),
  clientChatId: z.string().max(MAX_TELEMETRY_CLIENT_ID_LENGTH).optional(),
  clientUserMessageId: z
    .string()
    .max(MAX_TELEMETRY_CLIENT_ID_LENGTH)
    .optional(),
  clientRepoId: z.string().max(MAX_TELEMETRY_CLIENT_ID_LENGTH).optional(),
  clientPipelineId: z.string().max(MAX_TELEMETRY_CLIENT_ID_LENGTH).optional(),
  clientPipelineExecutionId: z
    .string()
    .max(MAX_TELEMETRY_CLIENT_ID_LENGTH)
    .optional(),
  turnSource: AgentTurnSourceSchema.optional(),
  awaitingWake: z.literal(true).optional(),
  summary: z.string().max(MAX_TELEMETRY_SUMMARY_BYTES).optional(),
  body: z.string().max(MAX_TELEMETRY_BODY_BYTES).optional(),
  contentHash: z.string().max(MAX_TELEMETRY_CONTENT_HASH_LENGTH).optional(),
  aiCreditsRouted: z.boolean().optional(),
  providerAccountKey: z.string().max(MAX_TELEMETRY_NAME_LENGTH).optional(),
  providerAccountEmail: z.string().max(MAX_TELEMETRY_NAME_LENGTH).optional(),
  providerPlanType: z.string().max(MAX_TELEMETRY_NAME_LENGTH).optional(),
});

export const TelemetryPlanWirePayloadSchema = z.strictObject({
  clientPlanId: z.string().min(1).max(MAX_TELEMETRY_CLIENT_ID_LENGTH),
  title: z.string().max(MAX_TELEMETRY_LABEL_LENGTH),
  reviewStatus: z.string().max(MAX_TELEMETRY_REVIEW_STATUS_LENGTH),
  planVersion: z.number().int().nonnegative().optional(),
  planTextBytes: z.number().int().nonnegative().optional(),
  planLineCount: z.number().int().nonnegative().optional(),
  clientChatId: z.string().max(MAX_TELEMETRY_CLIENT_ID_LENGTH).optional(),
  summary: z.string().max(MAX_TELEMETRY_SUMMARY_BYTES).optional(),
  body: z.string().max(MAX_TELEMETRY_BODY_BYTES).optional(),
  contentHash: z.string().max(MAX_TELEMETRY_CONTENT_HASH_LENGTH).optional(),
  implementationStartedAt: ISO_TIMESTAMP.optional(),
});

export const TelemetryPullRequestStateSchema = z.enum(PR_STATES);

export const TelemetryPullRequestWirePayloadSchema = z.strictObject({
  repoId: z.string().min(1).max(MAX_TELEMETRY_CLIENT_ID_LENGTH),
  repoName: z.string().min(1).max(MAX_TELEMETRY_NAME_LENGTH),
  prNumber: z.number().int().positive(),
  prUrl: z.string().max(MAX_TELEMETRY_PR_URL_LENGTH),
  title: z.string().max(MAX_TELEMETRY_LABEL_LENGTH),
  state: TelemetryPullRequestStateSchema,
  checkStatus: z.enum(PR_CHECK_STATUSES),
  reviewStatus: z.enum(PR_REVIEW_STATUSES),
  hasConflicts: z.boolean(),
  commentCount: z.number().int().nonnegative(),
  prUpdatedAt: ISO_TIMESTAMP.optional(),
  lastCheckedAt: ISO_TIMESTAMP.optional(),
  openedAt: ISO_TIMESTAMP.optional(),
  mergedAt: ISO_TIMESTAMP.optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  changedFiles: z.number().int().nonnegative().optional(),
});

export const TelemetryPipelineRunWirePayloadSchema = z.strictObject({
  clientPipelineRunId: z.string().min(1).max(MAX_TELEMETRY_CLIENT_ID_LENGTH),
  pipelineId: z.string().min(1).max(MAX_TELEMETRY_CLIENT_ID_LENGTH),
  pipelineName: z.string().max(MAX_TELEMETRY_NAME_LENGTH),
  status: z.enum(PIPELINE_RUN_STATUSES),
  startedAt: ISO_TIMESTAMP,
  completedAt: ISO_TIMESTAMP.optional(),
  runDurationMs: z.number().finite().nonnegative().optional(),
  jobCount: z.number().int().nonnegative().optional(),
  stepCount: z.number().int().nonnegative().optional(),
  agentStepCount: z.number().int().nonnegative().optional(),
  retryCount: z.number().int().nonnegative().optional(),
});

export const TelemetrySummarySnapshotWirePayloadSchema = z.strictObject({
  clientSnapshotId: z.string().min(1).max(MAX_TELEMETRY_CLIENT_ID_LENGTH),
  generatedAt: ISO_TIMESTAMP,
  summary: z.string().max(MAX_TELEMETRY_SUMMARY_BYTES),
});

export const CoreConfigTelemetrySyncStatusGetParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CoreConfigTelemetrySyncNowParamsSchema = z.strictObject({
  userInitiated: z.boolean().optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const CoreConfigTelemetrySyncActivityRecordParamsSchema = z.strictObject(
  {
    projectId: ID_STRING,
    worktreeId: ID_STRING,
    at: ISO_TIMESTAMP.optional(),
    _meta: CanopyRequestMetadataSchema.optional(),
  },
);

export const CoreConfigTelemetrySyncActivityRecordResultSchema = z.strictObject(
  {
    recorded: z.boolean(),
  },
);

export const CoreConfigTelemetrySyncWorktreeParamsSchema = z.strictObject({
  projectId: ID_STRING,
  worktreeId: ID_STRING,
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const CoreConfigTelemetrySyncWorktreeDrainParamsSchema = z.strictObject({
  projectId: ID_STRING,
  worktreeId: ID_STRING,
  /**
   * When true (reconnect/teardown replay after an earlier failed drain), persist
   * the deletion tombstone and drop queued work locally without waiting on a
   * remote cloud upload.
   */
  fenceOnly: z.boolean().optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const CoreConfigTelemetrySyncWorktreeRefreshParamsSchema =
  z.strictObject({
    projectId: ID_STRING,
    worktreeId: ID_STRING,
    targetOrganizationId: ID_STRING.nullable().optional(),
    _meta: CanopyRequestMetadataSchema.optional(),
  });

export const CoreConfigTelemetrySyncAttentionRecordParamsSchema =
  z.strictObject({
    projectId: ID_STRING,
    worktreeId: ID_STRING,
    chatId: ID_STRING,
    state: z.enum(TELEMETRY_ATTENTION_STATES),
    reason: z.enum(TELEMETRY_ATTENTION_REASONS),
    since: ISO_TIMESTAMP.optional(),
    detail: z.string().max(MAX_TELEMETRY_LABEL_LENGTH).optional(),
    _meta: CanopyRequestMetadataSchema.optional(),
  });

export const CoreConfigTelemetrySyncPreferencesRefreshParamsSchema =
  z.strictObject({
    _meta: CanopyRequestMetadataSchema.optional(),
  });

export const CoreConfigTelemetrySyncIngestSessionParamsSchema = z.strictObject({
  projectId: ID_STRING,
  worktreeId: ID_STRING,
  chatId: ID_STRING,
  /**
   * When `useSelectedContext` is true, `selectedOrganizationId` overrides the
   * daemon's stored workspace context selection (null means personal).
   */
  useSelectedContext: z.boolean().optional(),
  selectedOrganizationId: ID_STRING.nullable().optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const CoreConfigTelemetrySyncIngestSessionResultSchema =
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('ok'),
      workspaceLocalId: z.string().min(1).max(MAX_TELEMETRY_CLIENT_ID_LENGTH),
      worktreeLocalId: z.string().min(1).max(MAX_TELEMETRY_CLIENT_ID_LENGTH),
    }),
    z.strictObject({
      status: z.literal('no-activity'),
    }),
    z.strictObject({
      status: z.literal('blocked-by-org-policy'),
      scope: z.enum(['metadata', 'plans', 'summaries', 'transcripts']),
      organizationNames: z.array(z.string().max(256)).max(64),
    }),
    z.strictObject({
      status: z.literal('incomplete'),
      reason: z.string().min(1).max(256),
    }),
  ]);

export type CoreConfigTelemetrySyncIngestSessionResult = z.output<
  typeof CoreConfigTelemetrySyncIngestSessionResultSchema
>;

/**
 * Desktop's `runs:share-eligibility` probe (CAN-9910): whether a chat's run
 * can be shared at all, without doing any of the share work. Same session
 * identity and selected-organization override as `session.ingestForShare`.
 */
export const CoreConfigTelemetrySyncShareEligibilityParamsSchema =
  z.strictObject({
    projectId: ID_STRING,
    worktreeId: ID_STRING,
    chatId: ID_STRING,
    useSelectedContext: z.boolean().optional(),
    selectedOrganizationId: ID_STRING.nullable().optional(),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  });

const AUDIT_RETENTION_DAYS = z.number().int().min(1).max(365);

export const CoreConfigTelemetrySyncShareEligibilityResultSchema = z.union([
  z.strictObject({
    shareable: z.literal(true),
    auditRetentionDays: AUDIT_RETENTION_DAYS,
  }),
  z.strictObject({
    shareable: z.literal(false),
    reason: z.literal('no-activity'),
    auditRetentionDays: AUDIT_RETENTION_DAYS,
  }),
  z.strictObject({
    shareable: z.literal(false),
    reason: z.literal('blocked-by-org-policy'),
    auditRetentionDays: AUDIT_RETENTION_DAYS,
    blockedByOrganizationNames: z.array(z.string().max(256)).max(64),
  }),
]);

export type CoreConfigTelemetrySyncShareEligibilityParams = z.input<
  typeof CoreConfigTelemetrySyncShareEligibilityParamsSchema
>;
export type CoreConfigTelemetrySyncShareEligibilityResult = z.output<
  typeof CoreConfigTelemetrySyncShareEligibilityResultSchema
>;

export const CoreConfigTelemetrySyncIngestEventParamsSchema =
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('turn'),
      projectId: ID_STRING,
      worktreeId: ID_STRING,
      turn: TelemetryTurnWirePayloadSchema,
      isWorkflowTranscript: z.boolean().optional(),
      memoryExcluded: z.boolean().optional(),
      capturedAt: ISO_TIMESTAMP.optional(),
      _meta: CanopyRequestMetadataSchema.optional(),
    }),
    z.strictObject({
      kind: z.literal('plan'),
      projectId: ID_STRING,
      worktreeId: ID_STRING,
      plan: TelemetryPlanWirePayloadSchema,
      capturedAt: ISO_TIMESTAMP.optional(),
      _meta: CanopyRequestMetadataSchema.optional(),
    }),
    z.strictObject({
      kind: z.literal('summary'),
      projectId: ID_STRING,
      worktreeId: ID_STRING,
      summary: z.string().max(MAX_TELEMETRY_SUMMARY_BYTES),
      snapshot: TelemetrySummarySnapshotWirePayloadSchema.optional(),
      capturedAt: ISO_TIMESTAMP.optional(),
      _meta: CanopyRequestMetadataSchema.optional(),
    }),
    z.strictObject({
      kind: z.literal('pullRequests'),
      projectId: ID_STRING,
      worktreeId: ID_STRING,
      pullRequests: z
        .array(TelemetryPullRequestWirePayloadSchema)
        .max(MAX_TELEMETRY_PULL_REQUESTS_PER_WORKTREE),
      capturedAt: ISO_TIMESTAMP.optional(),
      _meta: CanopyRequestMetadataSchema.optional(),
    }),
    z.strictObject({
      kind: z.literal('pipelineRun'),
      projectId: ID_STRING,
      worktreeId: ID_STRING,
      pipelineRun: TelemetryPipelineRunWirePayloadSchema,
      capturedAt: ISO_TIMESTAMP.optional(),
      _meta: CanopyRequestMetadataSchema.optional(),
    }),
    z.strictObject({
      kind: z.literal('hostContext'),
      relayDeviceId: z.string().min(1).max(256).nullable().optional(),
      notificationProducerId: z.string().min(1).max(256).nullable().optional(),
      _meta: CanopyRequestMetadataSchema.optional(),
    }),
  ]);

export type CoreConfigTelemetrySyncIngestEventParams = z.output<
  typeof CoreConfigTelemetrySyncIngestEventParamsSchema
>;

export const CoreConfigTelemetrySyncIngestEventResultSchema = z.strictObject({
  accepted: z.boolean(),
});

export const CoreConfigTelemetrySyncReconcileGetStateParamsSchema =
  z.strictObject({
    projectId: ID_STRING.optional(),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  });

export const CoreConfigTelemetrySyncReconcileGetStateResultSchema =
  z.strictObject({
    syncedKeysByProject: z.record(
      z.string().max(256),
      z.array(z.string().max(256)).max(5_000),
    ),
    syncedUrls: z
      .array(z.string().max(MAX_TELEMETRY_PR_URL_LENGTH))
      .max(10_000),
    syncedStates: z
      .array(
        z.strictObject({
          url: z.string().max(MAX_TELEMETRY_PR_URL_LENGTH),
          state: TelemetryPullRequestStateSchema.nullable(),
        }),
      )
      .max(10_000),
  });

export const CoreConfigTelemetrySyncReconcileEnqueueParamsSchema =
  z.strictObject({
    projectId: ID_STRING,
    payloads: z
      .array(TelemetryPullRequestWirePayloadSchema)
      .max(MAX_TELEMETRY_PULL_REQUESTS_PER_WORKTREE * 20),
    stateUpdate: z.boolean().optional(),
    _meta: CanopyRequestMetadataSchema.optional(),
  });

export const CoreConfigTelemetrySyncReconcileEnqueueResultSchema =
  z.strictObject({
    enqueued: z.number().int().nonnegative(),
    acceptedUrls: z
      .array(z.string().max(MAX_TELEMETRY_PR_URL_LENGTH))
      .max(MAX_TELEMETRY_PULL_REQUESTS_PER_WORKTREE * 20),
  });

export const CoreConfigTelemetrySyncErrorSchema = inherentOperationErrorSchema([
  'core.config.invalidState',
]);

export const CORE_CONFIG_TELEMETRY_SYNC_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.config.telemetrySync.status.get': defineCanopyQuery({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
      params: CoreConfigTelemetrySyncStatusGetParamsSchema,
      result: CoreConfigTelemetrySyncStatusSnapshotSchema,
      error: CoreConfigTelemetrySyncErrorSchema,
    }),
    'core.config.telemetrySync.reconcile.getState': defineCanopyQuery({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
      params: CoreConfigTelemetrySyncReconcileGetStateParamsSchema,
      result: CoreConfigTelemetrySyncReconcileGetStateResultSchema,
      error: CoreConfigTelemetrySyncErrorSchema,
    }),
    'core.config.telemetrySync.session.shareEligibility': defineCanopyQuery({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
      params: CoreConfigTelemetrySyncShareEligibilityParamsSchema,
      result: CoreConfigTelemetrySyncShareEligibilityResultSchema,
      error: CoreConfigTelemetrySyncErrorSchema,
    }),
  });

export const CORE_CONFIG_TELEMETRY_SYNC_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.config.telemetrySync.syncNow': defineCanopyInstruction({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
      params: CoreConfigTelemetrySyncNowParamsSchema,
      result: CoreConfigTelemetrySyncStatusSnapshotSchema,
      error: CoreConfigTelemetrySyncErrorSchema,
    }),
    'core.config.telemetrySync.activity.record': defineCanopyInstruction({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
      params: CoreConfigTelemetrySyncActivityRecordParamsSchema,
      result: CoreConfigTelemetrySyncActivityRecordResultSchema,
      error: CoreConfigTelemetrySyncErrorSchema,
    }),
    'core.config.telemetrySync.worktree.flush': defineCanopyInstruction({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
      params: CoreConfigTelemetrySyncWorktreeParamsSchema,
      result: z.strictObject({ flushed: z.literal(true) }),
      error: CoreConfigTelemetrySyncErrorSchema,
    }),
    'core.config.telemetrySync.worktree.refreshMetadata':
      defineCanopyInstruction({
        plane: 'core',
        domain: 'config',
        version: 1,
        placement: 'core-only',
        idempotency: 'inherent',
        requiredGrants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
        params: CoreConfigTelemetrySyncWorktreeRefreshParamsSchema,
        result: z.strictObject({ queued: z.boolean() }),
        error: CoreConfigTelemetrySyncErrorSchema,
      }),
    'core.config.telemetrySync.worktree.drainForDeletion':
      defineCanopyInstruction({
        plane: 'core',
        domain: 'config',
        version: 1,
        placement: 'core-only',
        idempotency: 'inherent',
        requiredGrants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
        params: CoreConfigTelemetrySyncWorktreeDrainParamsSchema,
        result: z.strictObject({ drained: z.literal(true) }),
        error: CoreConfigTelemetrySyncErrorSchema,
      }),
    'core.config.telemetrySync.attention.record': defineCanopyInstruction({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
      params: CoreConfigTelemetrySyncAttentionRecordParamsSchema,
      result: z.strictObject({ queued: z.boolean() }),
      error: CoreConfigTelemetrySyncErrorSchema,
    }),
    'core.config.telemetrySync.preferences.refresh': defineCanopyInstruction({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
      params: CoreConfigTelemetrySyncPreferencesRefreshParamsSchema,
      result: CoreConfigTelemetrySyncStatusSnapshotSchema,
      error: CoreConfigTelemetrySyncErrorSchema,
    }),
    'core.config.telemetrySync.session.ingestForShare': defineCanopyInstruction(
      {
        plane: 'core',
        domain: 'config',
        version: 1,
        placement: 'core-only',
        idempotency: 'inherent',
        requiredGrants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
        params: CoreConfigTelemetrySyncIngestSessionParamsSchema,
        result: CoreConfigTelemetrySyncIngestSessionResultSchema,
        error: CoreConfigTelemetrySyncErrorSchema,
      },
    ),
    'core.config.telemetrySync.ingest.event': defineCanopyInstruction({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
      params: CoreConfigTelemetrySyncIngestEventParamsSchema,
      result: CoreConfigTelemetrySyncIngestEventResultSchema,
      error: CoreConfigTelemetrySyncErrorSchema,
    }),
    'core.config.telemetrySync.reconcile.enqueue': defineCanopyInstruction({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
      params: CoreConfigTelemetrySyncReconcileEnqueueParamsSchema,
      result: CoreConfigTelemetrySyncReconcileEnqueueResultSchema,
      error: CoreConfigTelemetrySyncErrorSchema,
    }),
  });

export const CoreConfigTelemetrySyncStatusEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CoreConfigTelemetrySyncStatusEventsOpenResultSchema =
  z.strictObject({
    subscriptionId: z.string().min(1).max(512),
    acceptedCursor: CanopyStreamCursorSchema.nullable(),
  });

export const CORE_CONFIG_TELEMETRY_SYNC_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.config.telemetrySync.status.events': defineCanopyStream({
      plane: 'core',
      domain: 'config',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
      params: CoreConfigTelemetrySyncStatusEventsParamsSchema,
      openResult: CoreConfigTelemetrySyncStatusEventsOpenResultSchema,
      item: CoreConfigTelemetrySyncStatusSnapshotSchema,
      end: CanopyStreamEndSchema.extend({
        error: CoreConfigTelemetrySyncErrorSchema.nullable(),
      }),
      error: CoreConfigTelemetrySyncErrorSchema,
    }),
  });

// Re-export limits used by callers constructing bounded telemetry-sync payloads.
export const TELEMETRY_SYNC_WIRE_LIMITS = {
  maxPlansPerWorktree: MAX_TELEMETRY_PLANS_PER_WORKTREE,
  maxPipelineRunsPerWorktree: MAX_TELEMETRY_PIPELINE_RUNS_PER_WORKTREE,
  maxPullRequestsPerWorktree: MAX_TELEMETRY_PULL_REQUESTS_PER_WORKTREE,
} as const;
