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

/*
 * `worker.agent.providerUsage.*` (CAN-9909): the cached provider quota
 * projection behind `provider-usage:load`, held by core-daemon.
 *
 * Interim host-fact snapshot (CR 805): Electron main still owns the usage
 * authority (observability, the account proxy and the AI Credits routing
 * choice) and publishes the curated, wire-bounded projection it derives from
 * them, with no provider read, credential or routing decision. The daemon
 * keeps the newest revision per publishing desktop instance and answers loads
 * from it; it never calls back into main. A load names the publisher and the
 * lowest revision it accepts, so a snapshot from another desktop instance, an
 * invalidated snapshot or one older than main's newest publish is refused
 * typed instead of served. Refresh is coordinated by the same worker against the held revision.
 */

/** Held only by the launching desktop's proven peer. */
export const WORKER_AGENT_PROVIDER_USAGE_GRANT =
  'worker.agent.providerUsage' as const;

export const WORKER_AGENT_PROVIDER_USAGE_CODES = {
  /** No snapshot from this publisher, or the publisher invalidated it. */
  unavailable: 'worker.agent.providerUsageUnavailable',
  /** The held snapshot is older than the revision the reader requires. */
  stale: 'worker.agent.providerUsageStale',
  /** A publish older than, or differing at, the held revision. */
  revisionConflict: 'worker.agent.providerUsageRevisionConflict',
} as const;

// Generous: main already bounds what it can, and one long upstream label
// must not withdraw every provider's quotas (the Remote Control decoder
// sets no string bound at all).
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

/**
 * The curated `provider_usage` projection (Remote Control shell
 * `RemoteControlProviderUsageProjection`): display fields only, never a
 * credential, host path, proxy message or raw provider response.
 */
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

/** One desktop app run; a new run never reads the previous run's snapshot. */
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
      /** Why main has no projection to publish for this revision. */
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
  /** The newest revision the reader published; anything older is stale. */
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

/**
 * Which read a refresh asks for (CAN-9905). Cursor and Antigravity read
 * their own sign-in, the `subscription` source, in either scope. `routed` (the default) is
 * Remote Control's: the account proxy while it serves the provider,
 * otherwise the native sign-in. `native` is the desktop Usage surface's:
 * the provider's own sign-in, a newer read that never joins an older one.
 */
export const WorkerAgentProviderUsageRefreshScopeSchema = z.enum([
  'routed',
  'native',
]);
export type WorkerAgentProviderUsageRefreshScope = z.output<
  typeof WorkerAgentProviderUsageRefreshScopeSchema
>;

// The publisher reports only a monotonic account/routing epoch. Connection
// strings, credential identities and the provider response stay off the wire.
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
      // Republishing a held revision with the same state is accepted again.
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
