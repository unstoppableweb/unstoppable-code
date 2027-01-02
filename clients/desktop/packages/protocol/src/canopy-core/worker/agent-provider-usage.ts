import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import {
  antigravityAccountSnapshotSchema,
  openCodeAccountSnapshotSchema,
  REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNT_LABEL_LENGTH,
  REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNT_WINDOWS,
  REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNTS,
  REMOTE_CONTROL_PROVIDER_USAGE_PROVIDERS,
} from '../../remote-control/shell';

export const WORKER_AGENT_PROVIDER_USAGE_GRANT =
  'worker.agent.providerUsage' as const;

export const WORKER_AGENT_PROVIDER_USAGE_CODES = {
  unavailable: 'worker.agent.providerUsageUnavailable',
  stale: 'worker.agent.providerUsageStale',
  revisionConflict: 'worker.agent.providerUsageRevisionConflict',
} as const;

const MAX_TEXT = 16_384;
const MAX_ENTRY_WINDOWS = 100;
const text = z.string().max(MAX_TEXT);
const label = z
  .string()
  .max(REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNT_LABEL_LENGTH);
const timestamp = z.string().min(1).max(64);
const finite = z.number().finite();

const errorSchema = z.strictObject({
  kind: z.enum(['auth', 'network', 'service', 'unsupported', 'unknown']),
  message: text,
});

const windowSchema = z.strictObject({
  id: z.string().min(1).max(MAX_TEXT),
  label: text,
  unlimited: z.boolean().optional(),
  usedPercent: finite.optional(),
  resetsAt: timestamp.optional(),
  windowDurationMs: finite.optional(),
  credits: z
    .strictObject({
      unit: z.enum(['usd', 'credits']),
      spent: finite.optional(),
      remaining: finite.optional(),
      total: finite.optional(),
    })
    .optional(),
  spend: z
    .strictObject({
      currency: z.string().max(64).optional(),
      used: finite.optional(),
      limit: finite.nullable().optional(),
      isEnabled: z.boolean().optional(),
    })
    .optional(),
});

const accountSchema = z.strictObject({
  id: z.string().min(1).max(MAX_TEXT),
  label: label.optional(),
  planLabel: label.optional(),
  status: z.enum([
    'active',
    'cooling',
    'error',
    'disabled',
    'refreshing',
    'pending',
  ]),
  signInRequired: z.literal(true).optional(),
  availableAt: timestamp.optional(),
  usageSource: z.enum(['live', 'passive']).optional(),
  lastUpdatedAt: timestamp.optional(),
  error: errorSchema.optional(),
  retryAt: timestamp.optional(),
  windows: z
    .array(windowSchema)
    .max(REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNT_WINDOWS),
});

const entrySchema = z.strictObject({
  provider: z.enum(REMOTE_CONTROL_PROVIDER_USAGE_PROVIDERS),
  authState: z.enum(['authenticated', 'unauthenticated', 'unknown', 'error']),
  accountEmail: text.optional(),
  accountLabel: text.optional(),
  planLabel: text.optional(),
  lastUpdatedAt: timestamp.optional(),
  error: errorSchema.optional(),
  windows: z.array(windowSchema).max(MAX_ENTRY_WINDOWS),
  accounts: z
    .array(accountSchema)
    .max(REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNTS)
    .optional(),
});

export const WorkerAgentProviderUsageProjectionSchema = z
  .strictObject({
    openCodeAccounts: openCodeAccountSnapshotSchema.optional(),
    antigravityAccount: antigravityAccountSnapshotSchema.optional(),
    updatedAt: timestamp,
    providers: z
      .array(entrySchema)
      .max(REMOTE_CONTROL_PROVIDER_USAGE_PROVIDERS.length),
  })
  .superRefine((projection, context) => {
    const providers = new Set<string>();
    for (const [index, entry] of projection.providers.entries()) {
      if (providers.has(entry.provider))
        context.addIssue({
          code: 'custom',
          path: ['providers', index, 'provider'],
          message: 'Each provider appears once.',
        });
      providers.add(entry.provider);
      const ids = new Set<string>();
      for (const [accountIndex, account] of (entry.accounts ?? []).entries()) {
        if (ids.has(account.id))
          context.addIssue({
            code: 'custom',
            path: ['providers', index, 'accounts', accountIndex, 'id'],
            message: 'Each account id appears once per provider.',
          });
        ids.add(account.id);
      }
    }
  });
export type WorkerAgentProviderUsageProjection = z.output<
  typeof WorkerAgentProviderUsageProjectionSchema
>;

const publisherId = z.string().uuid();
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const WorkerAgentProviderUsageSnapshotStateSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('present'),
      projection: WorkerAgentProviderUsageProjectionSchema,
    }),
    z.strictObject({
      kind: z.literal('absent'),
      reason: z.enum(['invalidated', 'unavailable']),
    }),
  ],
);
export type WorkerAgentProviderUsageSnapshotState = z.output<
  typeof WorkerAgentProviderUsageSnapshotStateSchema
>;

export const WorkerAgentProviderUsageSnapshotPublishParamsSchema =
  z.strictObject({
    publisherId,
    revision,
    state: WorkerAgentProviderUsageSnapshotStateSchema,
    _meta: CanopyRequestMetadataSchema.optional(),
  });
export type WorkerAgentProviderUsageSnapshotPublishParams = z.input<
  typeof WorkerAgentProviderUsageSnapshotPublishParamsSchema
>;
export const WorkerAgentProviderUsageSnapshotPublishResultSchema =
  z.strictObject({ publisherId, revision });
export type WorkerAgentProviderUsageSnapshotPublishResult = z.output<
  typeof WorkerAgentProviderUsageSnapshotPublishResultSchema
>;

export const WorkerAgentProviderUsageLoadParamsSchema = z.strictObject({
  publisherId,
  minRevision: revision,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type WorkerAgentProviderUsageLoadParams = z.input<
  typeof WorkerAgentProviderUsageLoadParamsSchema
>;
export const WorkerAgentProviderUsageLoadResultSchema = z.strictObject({
  revision,
  projection: WorkerAgentProviderUsageProjectionSchema,
});
export type WorkerAgentProviderUsageLoadResult = z.output<
  typeof WorkerAgentProviderUsageLoadResultSchema
>;

const refreshProvider = z.enum([
  'claude',
  'codex',
  'copilot',
  'opencode',
  'cursor',
  'antigravity',
]);
const ticket = z.string().uuid();

export const WorkerAgentProviderUsageRefreshScopeSchema = z.enum([
  'routed',
  'native',
]);
export type WorkerAgentProviderUsageRefreshScope = z.output<
  typeof WorkerAgentProviderUsageRefreshScopeSchema
>;

export const WorkerAgentProviderUsageRefreshParamsSchema = z.strictObject({
  publisherId,
  revision,
  epoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  provider: refreshProvider,
  scope: WorkerAgentProviderUsageRefreshScopeSchema.optional(),
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('begin') }),
    z.strictObject({ kind: z.literal('complete'), ticket }),
    z.strictObject({ kind: z.literal('failed'), ticket }),
  ]),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type WorkerAgentProviderUsageRefreshParams = z.input<
  typeof WorkerAgentProviderUsageRefreshParamsSchema
>;

export const WorkerAgentProviderUsageRefreshResultSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('read'),
      ticket,
      source: z.enum([
        'subscription',
        'proxy',
        'copilotQuota',
        'openCodeAccounts',
      ]),
    }),
    z.strictObject({
      kind: z.literal('done'),
      revision,
      projection: WorkerAgentProviderUsageProjectionSchema,
    }),
  ],
);
export type WorkerAgentProviderUsageRefreshResult = z.output<
  typeof WorkerAgentProviderUsageRefreshResultSchema
>;

const loadError = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      WORKER_AGENT_PROVIDER_USAGE_CODES.unavailable,
      WORKER_AGENT_PROVIDER_USAGE_CODES.stale,
    ])
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});
const publishError = CanopyErrorPayloadSchema.extend({
  code: z
    .literal(WORKER_AGENT_PROVIDER_USAGE_CODES.revisionConflict)
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const WORKER_AGENT_PROVIDER_USAGE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('worker', {
    'worker.agent.providerUsage.load': defineCanopyQuery({
      plane: 'worker',
      domain: 'agent',
      placement: 'worker-only',
      version: 1,
      requiredGrants: [WORKER_AGENT_PROVIDER_USAGE_GRANT],
      idempotency: 'inherent',
      params: WorkerAgentProviderUsageLoadParamsSchema,
      result: WorkerAgentProviderUsageLoadResultSchema,
      error: loadError,
    }),
  });

export const WORKER_AGENT_PROVIDER_USAGE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.providerUsage.refresh': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      placement: 'worker-only',
      version: 1,
      requiredGrants: [WORKER_AGENT_PROVIDER_USAGE_GRANT],
      idempotency: 'none',
      params: WorkerAgentProviderUsageRefreshParamsSchema,
      result: WorkerAgentProviderUsageRefreshResultSchema,
      error: loadError,
    }),
    'worker.agent.providerUsage.snapshot.publish': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      placement: 'worker-only',
      version: 1,
      requiredGrants: [WORKER_AGENT_PROVIDER_USAGE_GRANT],
      idempotency: 'inherent',
      params: WorkerAgentProviderUsageSnapshotPublishParamsSchema,
      result: WorkerAgentProviderUsageSnapshotPublishResultSchema,
      error: publishError,
    }),
  });

export const WORKER_AGENT_PROVIDER_USAGE_OPERATIONS = [
  'worker.agent.providerUsage.load',
  'worker.agent.providerUsage.refresh',
  'worker.agent.providerUsage.snapshot.publish',
] as const;
