import { z } from 'zod';
import {
  AgentDelegationSnapshotSchema,
  DelegationIdentifierSchema,
} from '../../../delegation/wire';
import { managedDelegationLifetimeStatusSchema } from '../../../delegation/lifetime';
import { WorkerAgentTurnSteerAdmissionSchema } from '../../worker/agent-turn-control';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  MANAGED_DELEGATION_GRANTS,
  ManagedDelegationQueryErrorSchema,
} from './operations';

/*
 * Managed delegation viewer reads and change feeds (CAN-3166, CAN-9909):
 * the desktop delegation viewer's reads of stored and live delegations,
 * served by core-daemon for the launching desktop peer. They share the
 * `core.managedDelegation` grants and error codes with the operations in
 * `./operations`; `core.delegation.*` stays reserved for cross-host
 * RuntimeDelegation records.
 */

const id = z.string().min(1).max(512);
const nonNegativeInt = z.number().int().nonnegative();
const positiveInt = z.number().int().min(1);
const revisionHash = z.string().regex(/^[a-f0-9]{40,64}$/);

/** Worktree scope params shared by delegation scope queries and controls. */
export const DelegationScopeParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
});

/** Root chat target params shared by delegation chat queries and controls. */
export const DelegationChatParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
});

/** Isolated worktree read params pinned to the delegate's starting revision. */
export const DelegationRevisionParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  delegationId: DelegationIdentifierSchema,
  revision: revisionHash,
});

export const DelegationEmptyParamsSchema = z.strictObject({});

export const DelegationTranscriptGetParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  delegationId: DelegationIdentifierSchema,
  runGeneration: positiveInt,
  archivedContainerId: id.optional(),
  standaloneHistory: z.boolean().optional(),
});

export const DelegationTranscriptPageParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  delegationId: DelegationIdentifierSchema,
  beforeSequence: nonNegativeInt.max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  runGeneration: positiveInt.max(Number.MAX_SAFE_INTEGER).optional(),
  sinceRevision: nonNegativeInt.max(Number.MAX_SAFE_INTEGER).optional(),
});

export const DelegationStreamEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});

export const DelegationStreamOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const DelegationStreamEndSchema = CanopyStreamEndSchema.extend({
  error: ManagedDelegationQueryErrorSchema.nullable(),
});

export const DelegationMessageAuthorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user') }),
  z.object({
    kind: z.literal('agent'),
    depth: nonNegativeInt,
    delegationId: z.string().optional(),
    description: z.string().optional(),
  }),
]);

const DelegationTranscriptItemBaseShape = {
  id: z.string(),
  sequence: nonNegativeInt,
  occurredAt: nonNegativeInt,
  truncated: z.literal(true).optional(),
};

export const DelegationTranscriptItemSchema = z.discriminatedUnion('type', [
  z.object({
    ...DelegationTranscriptItemBaseShape,
    type: z.literal('text'),
    text: z.string(),
    author: DelegationMessageAuthorSchema.optional(),
    delivery: z.enum(['follow_up', 'steer']).optional(),
  }),
  z.object({
    ...DelegationTranscriptItemBaseShape,
    type: z.literal('thinking'),
    text: z.string(),
  }),
  z.object({
    ...DelegationTranscriptItemBaseShape,
    type: z.literal('tool'),
    toolName: z.string(),
    input: z.string(),
    output: z.string().optional(),
    isError: z.boolean().optional(),
  }),
]);

export const DelegationRootEntrySchema = z.object({
  chatId: z.string(),
  total: nonNegativeInt,
  live: nonNegativeInt,
  lastActivityAt: nonNegativeInt,
});

export const DelegationRootsListResultSchema = z.object({
  entries: z.array(DelegationRootEntrySchema),
});

export const DelegationReadSnapshotSchema =
  AgentDelegationSnapshotSchema.extend({
    control: AgentDelegationSnapshotSchema.shape.control
      .unwrap()
      .extend({
        steeringDelivery: WorkerAgentTurnSteerAdmissionSchema.optional(),
      })
      .optional(),
  });

export const DelegationTreeEntrySchema = z.object({
  snapshot: DelegationReadSnapshotSchema,
  description: z.string(),
  prompt: z.string(),
  executionMode: z.enum(['foreground', 'background']),
  runGeneration: positiveInt,
  sequence: nonNegativeInt,
  createdAt: nonNegativeInt,
  runStartedAt: nonNegativeInt.optional(),
  runSettledAt: nonNegativeInt.optional(),
  parentHarnessId: z.string(),
});

export const DelegationTreeGetResultSchema = z.object({
  entries: z.array(DelegationTreeEntrySchema),
});

export const ChatDelegationActivitySchema = z.object({
  projectId: z.string(),
  worktreeId: z.string(),
  chatId: z.string(),
  live: nonNegativeInt,
  queued: nonNegativeInt,
});

export const DelegationActivityListResultSchema = z.object({
  items: z.array(ChatDelegationActivitySchema),
});

export const DelegationTranscriptGetResultSchema = z.object({
  items: z.array(DelegationTranscriptItemSchema),
});

export const DelegationTranscriptPageResultSchema = z.object({
  task: z.object({
    description: z.string(),
    prompt: z.string(),
    executionMode: z.enum(['foreground', 'background']),
  }),
  snapshot: DelegationReadSnapshotSchema,
  runGeneration: positiveInt,
  revision: nonNegativeInt,
  items: z.array(DelegationTranscriptItemSchema),
  hasMore: z.boolean(),
  unchanged: z.literal(true).optional(),
});

export const DelegationWorktreeSummaryFileSchema = z.object({
  path: z.string(),
  additions: nonNegativeInt,
  deletions: nonNegativeInt,
  status: z.enum(['added', 'modified', 'deleted', 'renamed', 'untracked']),
});

export const DelegationWorktreeSummarySchema = z.object({
  delegationId: z.string(),
  checkout: z.enum(['retained', 'discarded', 'missing']),
  startingRevision: z.string(),
  startingSubject: z.string().optional(),
  startingBranch: z.string().optional(),
  filesChanged: nonNegativeInt,
  additions: nonNegativeInt,
  deletions: nonNegativeInt,
  commitsAhead: nonNegativeInt,
  untrackedFiles: nonNegativeInt,
  applyState: z.enum(['not_applied', 'applied', 'apply_failed', 'discarded']),
  topFiles: z.array(DelegationWorktreeSummaryFileSchema),
  truncated: z.boolean(),
});

export const DelegationWorktreeSummaryResultSchema = z.object({
  summary: DelegationWorktreeSummarySchema,
});

export const DelegationLifetimeStatusResultSchema =
  managedDelegationLifetimeStatusSchema;

export const DelegationPolicyRouteSchema = z.object({
  key: z.string(),
  billingGroup: z.string(),
  label: z.string(),
  availability: z.enum(['available', 'unavailable', 'unknown']),
  reason: z.string().optional(),
});

export const DelegationPolicyModelSchema = z.object({
  modelId: z.string(),
  label: z.string(),
  vendor: z.string().optional(),
  family: z.object({ id: z.string(), label: z.string() }).optional(),
  provider: z.object({ id: z.string(), label: z.string() }).optional(),
  routes: z.array(DelegationPolicyRouteSchema),
  unavailableReason: z.string().optional(),
});

export const DelegationPolicyBillingGroupSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
});

export const DelegationPolicyCatalogSchema = z.object({
  models: z.array(DelegationPolicyModelSchema),
  billingGroups: z.array(DelegationPolicyBillingGroupSchema),
});

export const DelegationModelPolicyCatalogResultSchema = z.object({
  catalog: DelegationPolicyCatalogSchema,
});

export const DelegationWorkspaceChangeSchema = z.object({
  path: z.string(),
  change: z.enum(['added', 'modified', 'deleted']),
  diff: z.string().optional(),
  diffTruncated: z.boolean().optional(),
});

export const DelegationWorkspaceChangesSchema = z.object({
  files: z.array(DelegationWorkspaceChangeSchema),
  omittedFiles: nonNegativeInt.optional(),
});

export const DelegationChangesGetResultSchema = z.object({
  changes: DelegationWorkspaceChangesSchema,
});

export const DelegationActivityEventsItemSchema = z.strictObject({
  activity: ChatDelegationActivitySchema,
});

export const DelegationLifetimeEventsItemSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
});

export type DelegationScopeParams = z.output<
  typeof DelegationScopeParamsSchema
>;
export type DelegationChatParams = z.output<typeof DelegationChatParamsSchema>;
export type DelegationRevisionParams = z.output<
  typeof DelegationRevisionParamsSchema
>;
export type DelegationTranscriptGetParams = z.output<
  typeof DelegationTranscriptGetParamsSchema
>;
export type DelegationTranscriptPageParams = z.output<
  typeof DelegationTranscriptPageParamsSchema
>;
export type DelegationRootsListResult = z.output<
  typeof DelegationRootsListResultSchema
>;
export type DelegationTreeGetResult = z.output<
  typeof DelegationTreeGetResultSchema
>;
export type DelegationActivityListResult = z.output<
  typeof DelegationActivityListResultSchema
>;
export type DelegationTranscriptGetResult = z.output<
  typeof DelegationTranscriptGetResultSchema
>;
export type DelegationTranscriptPageResult = z.output<
  typeof DelegationTranscriptPageResultSchema
>;
export type DelegationWorktreeSummaryResult = z.output<
  typeof DelegationWorktreeSummaryResultSchema
>;
export type DelegationLifetimeStatusResult = z.output<
  typeof DelegationLifetimeStatusResultSchema
>;
export type DelegationModelPolicyCatalogResult = z.output<
  typeof DelegationModelPolicyCatalogResultSchema
>;
export type DelegationChangesGetResult = z.output<
  typeof DelegationChangesGetResultSchema
>;
export type DelegationActivityEventsItem = z.output<
  typeof DelegationActivityEventsItemSchema
>;
export type DelegationLifetimeEventsItem = z.output<
  typeof DelegationLifetimeEventsItemSchema
>;

export const CORE_MANAGED_DELEGATION_READ_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.managedDelegation.roots.list': defineCanopyQuery({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
      params: DelegationScopeParamsSchema,
      result: DelegationRootsListResultSchema,
      error: ManagedDelegationQueryErrorSchema,
    }),
    'core.managedDelegation.tree.get': defineCanopyQuery({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
      params: DelegationChatParamsSchema,
      result: DelegationTreeGetResultSchema,
      error: ManagedDelegationQueryErrorSchema,
    }),
    'core.managedDelegation.activity.list': defineCanopyQuery({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
      params: DelegationEmptyParamsSchema,
      result: DelegationActivityListResultSchema,
      error: ManagedDelegationQueryErrorSchema,
    }),
    'core.managedDelegation.transcript.get': defineCanopyQuery({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
      params: DelegationTranscriptGetParamsSchema,
      result: DelegationTranscriptGetResultSchema,
      error: ManagedDelegationQueryErrorSchema,
    }),
    'core.managedDelegation.transcript.page': defineCanopyQuery({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
      params: DelegationTranscriptPageParamsSchema,
      result: DelegationTranscriptPageResultSchema,
      error: ManagedDelegationQueryErrorSchema,
    }),
    'core.managedDelegation.worktree.summary': defineCanopyQuery({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
      params: DelegationRevisionParamsSchema,
      result: DelegationWorktreeSummaryResultSchema,
      error: ManagedDelegationQueryErrorSchema,
    }),
    'core.managedDelegation.lifetime.status': defineCanopyQuery({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
      params: DelegationScopeParamsSchema,
      result: DelegationLifetimeStatusResultSchema,
      error: ManagedDelegationQueryErrorSchema,
    }),
    'core.managedDelegation.modelPolicy.catalog': defineCanopyQuery({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
      params: DelegationEmptyParamsSchema,
      result: DelegationModelPolicyCatalogResultSchema,
      error: ManagedDelegationQueryErrorSchema,
    }),
    'core.managedDelegation.changes.get': defineCanopyQuery({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
      params: DelegationRevisionParamsSchema,
      result: DelegationChangesGetResultSchema,
      error: ManagedDelegationQueryErrorSchema,
    }),
  });

export const CORE_MANAGED_DELEGATION_READ_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.managedDelegation.activity.events': defineCanopyStream({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
      params: DelegationStreamEventsParamsSchema,
      openResult: DelegationStreamOpenResultSchema,
      item: DelegationActivityEventsItemSchema,
      end: DelegationStreamEndSchema,
      error: ManagedDelegationQueryErrorSchema,
    }),
    'core.managedDelegation.lifetime.events': defineCanopyStream({
      plane: 'core',
      domain: 'managedDelegation',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [MANAGED_DELEGATION_GRANTS.read],
      params: DelegationStreamEventsParamsSchema,
      openResult: DelegationStreamOpenResultSchema,
      item: DelegationLifetimeEventsItemSchema,
      end: DelegationStreamEndSchema,
      error: ManagedDelegationQueryErrorSchema,
    }),
  });
