import { z } from 'zod';

import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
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
import {
  CORE_WORKSPACE_CONTEXT_MAX_ORGANIZATIONS,
  CoreWorkspaceContextChangeReasonSchema,
  CoreWorkspaceContextSelectionSchema,
} from './context';

/*
 * `core.workspace.foreignActivity.*` (CAN-9912 L6): daemon-owned foreign
 * activity carryover ledger (`<dataRoot>/foreign-activity-ledger.json`) and
 * projection (`foreign-activity:get`, `foreign-activity:changed`).
 *
 * Restricted to the launching desktop's proven, windowless peer.
 */

const id = z.string().min(1).max(512);

export const CORE_WORKSPACE_FOREIGN_ACTIVITY_GRANTS = {
  host: 'core.workspace.foreignActivity.host',
} as const;

export const CORE_WORKSPACE_FOREIGN_ACTIVITY_ERROR_CODES = [
  'core.workspace.foreignActivity.unavailable',
] as const;

export type CoreWorkspaceForeignActivityErrorCode =
  (typeof CORE_WORKSPACE_FOREIGN_ACTIVITY_ERROR_CODES)[number];

export const CORE_WORKSPACE_FOREIGN_ACTIVITY_SOURCES = [
  'chat',
  'pipeline',
  'script',
] as const;

export const CoreWorkspaceForeignActivitySourceSchema = z.enum(
  CORE_WORKSPACE_FOREIGN_ACTIVITY_SOURCES,
);
export type CoreWorkspaceForeignActivitySource = z.output<
  typeof CoreWorkspaceForeignActivitySourceSchema
>;

export const CoreWorkspaceForeignActivityTargetSchema = z.strictObject({
  source: CoreWorkspaceForeignActivitySourceSchema,
  operationId: id,
  workspaceId: id,
  worktreeId: id,
  chatId: id.optional(),
  resultToken: z.string().max(1_024).nullable(),
});
export type CoreWorkspaceForeignActivityTarget = z.output<
  typeof CoreWorkspaceForeignActivityTargetSchema
>;

export const CoreWorkspaceForeignActivityWorkspaceSchema = z.strictObject({
  workspaceId: id,
  name: z.string().max(512),
  running: z.number().int().nonnegative(),
  unread: z.number().int().nonnegative(),
  interrupted: z.boolean(),
  latestTarget: CoreWorkspaceForeignActivityTargetSchema,
  stopTargets: z.array(CoreWorkspaceForeignActivityTargetSchema).max(2_000),
});
export type CoreWorkspaceForeignActivityWorkspace = z.output<
  typeof CoreWorkspaceForeignActivityWorkspaceSchema
>;

export const CoreWorkspaceForeignActivityGroupSchema = z.strictObject({
  context: CoreWorkspaceContextSelectionSchema,
  workspaces: z.array(CoreWorkspaceForeignActivityWorkspaceSchema).max(2_000),
});
export type CoreWorkspaceForeignActivityGroup = z.output<
  typeof CoreWorkspaceForeignActivityGroupSchema
>;

export const CoreWorkspaceForeignActivityProjectionSchema = z.strictObject({
  epoch: z.string().max(256),
  sequence: z.number().int().nonnegative(),
  groups: z.array(CoreWorkspaceForeignActivityGroupSchema).max(512),
});
export type CoreWorkspaceForeignActivityProjection = z.output<
  typeof CoreWorkspaceForeignActivityProjectionSchema
>;

export const CoreWorkspaceForeignActivitySourceOperationSchema = z.strictObject(
  {
    source: CoreWorkspaceForeignActivitySourceSchema,
    operationId: id,
    workspaceId: id,
    worktreeId: id,
    chatId: id.optional(),
    active: z.boolean(),
    resultToken: z.string().max(1_024).nullable(),
    unreadToken: z.string().max(1_024).nullable(),
  },
);
export type CoreWorkspaceForeignActivitySourceOperation = z.output<
  typeof CoreWorkspaceForeignActivitySourceOperationSchema
>;

export const CoreWorkspaceForeignActivityOperationSchema =
  CoreWorkspaceForeignActivitySourceOperationSchema.extend({
    context: CoreWorkspaceContextSelectionSchema,
  });
export type CoreWorkspaceForeignActivityOperation = z.output<
  typeof CoreWorkspaceForeignActivityOperationSchema
>;

export const CoreWorkspaceForeignActivityLedgerFileSchema = z.strictObject({
  version: z.literal(1),
  accountId: z.string().max(512),
  epoch: z.string().max(256),
  entries: z
    .array(
      z.strictObject({
        operation: CoreWorkspaceForeignActivityOperationSchema,
        baselineToken: z.string().max(1_024).nullable(),
        state: z.enum([
          'FOREIGN_ACTIVE',
          'FOREIGN_COMPLETED_UNREAD',
          'FOREIGN_COMPLETED_LINGER',
        ]),
        changedAt: z.number().finite(),
        interrupted: z.boolean().optional(),
      }),
    )
    .max(10_000),
});

export const CoreWorkspaceForeignActivitySourceSnapshotSchema = z.strictObject({
  sequence: z.number().int().nonnegative(),
  operations: z
    .array(CoreWorkspaceForeignActivitySourceOperationSchema)
    .max(10_000),
});
export type CoreWorkspaceForeignActivitySourceSnapshot = z.output<
  typeof CoreWorkspaceForeignActivitySourceSnapshotSchema
>;

export const CoreWorkspaceForeignActivitySourceUpdateSchema = z.strictObject({
  sequence: z.number().int().nonnegative(),
  operation: CoreWorkspaceForeignActivitySourceOperationSchema,
  removed: z.boolean().optional(),
});
export type CoreWorkspaceForeignActivitySourceUpdate = z.output<
  typeof CoreWorkspaceForeignActivitySourceUpdateSchema
>;

const organizationIds = z
  .array(id)
  .max(CORE_WORKSPACE_CONTEXT_MAX_ORGANIZATIONS);

export const CoreWorkspaceForeignActivitySyncActionSchema =
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('initialize'),
      accountId: z.string().max(512),
      accountStatus: z.enum(['ok', 'unavailable']),
      organizationProjectsAvailable: z.boolean(),
      context: CoreWorkspaceContextSelectionSchema,
      organizationIds,
      snapshot: CoreWorkspaceForeignActivitySourceSnapshotSchema,
    }),
    z.strictObject({
      kind: z.literal('reconcile'),
      generation: z.number().int().nonnegative(),
      organizationProjectsAvailable: z.boolean(),
      organizationIds,
      aliveOperations: z
        .array(CoreWorkspaceForeignActivitySourceOperationSchema)
        .max(10_000),
      settledOperations: z
        .array(CoreWorkspaceForeignActivitySourceOperationSchema)
        .max(10_000),
      hydratedSources: z.array(CoreWorkspaceForeignActivitySourceSchema).max(3),
    }),
    z.strictObject({
      kind: z.literal('sourceUpdate'),
      organizationProjectsAvailable: z.boolean(),
      organizationIds,
      event: CoreWorkspaceForeignActivitySourceUpdateSchema,
    }),
    z.strictObject({
      kind: z.literal('contextChange'),
      accountId: z.string().max(512),
      accountStatus: z.enum(['ok', 'unavailable']),
      organizationProjectsAvailable: z.boolean(),
      context: CoreWorkspaceContextSelectionSchema,
      organizationIds,
      reason: CoreWorkspaceContextChangeReasonSchema,
      snapshot: CoreWorkspaceForeignActivitySourceSnapshotSchema.optional(),
    }),
    z.strictObject({
      kind: z.literal('accountChange'),
      accountId: z.string().max(512),
      organizationProjectsAvailable: z.boolean(),
      context: CoreWorkspaceContextSelectionSchema,
      organizationIds,
      snapshot: CoreWorkspaceForeignActivitySourceSnapshotSchema.optional(),
    }),
  ]);
export type CoreWorkspaceForeignActivitySyncAction = z.output<
  typeof CoreWorkspaceForeignActivitySyncActionSchema
>;

export const CoreWorkspaceForeignActivityGetParamsSchema = z.strictObject({});
export type CoreWorkspaceForeignActivityGetParams = z.output<
  typeof CoreWorkspaceForeignActivityGetParamsSchema
>;

export const CoreWorkspaceForeignActivitySyncParamsSchema = z.strictObject({
  action: CoreWorkspaceForeignActivitySyncActionSchema,
});
export type CoreWorkspaceForeignActivitySyncParams = z.output<
  typeof CoreWorkspaceForeignActivitySyncParamsSchema
>;

export const CoreWorkspaceForeignActivitySyncResultSchema = z.strictObject({
  generation: z.number().int().nonnegative(),
  projection: CoreWorkspaceForeignActivityProjectionSchema,
  savedOperations: z
    .array(CoreWorkspaceForeignActivityOperationSchema)
    .max(10_000)
    .optional(),
});
export type CoreWorkspaceForeignActivitySyncResult = z.output<
  typeof CoreWorkspaceForeignActivitySyncResultSchema
>;

export const CoreWorkspaceForeignActivityEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export type CoreWorkspaceForeignActivityEventsParams = z.output<
  typeof CoreWorkspaceForeignActivityEventsParamsSchema
>;

export const CoreWorkspaceForeignActivityEventsOpenResultSchema =
  z.strictObject({
    subscriptionId: id,
    acceptedCursor: CanopyStreamCursorSchema.nullable(),
  });

export const CoreWorkspaceForeignActivityErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_WORKSPACE_FOREIGN_ACTIVITY_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CoreWorkspaceForeignActivityEventsEndSchema =
  CanopyStreamEndSchema.extend({
    error: CoreWorkspaceForeignActivityErrorSchema.nullable(),
  });

const BASE = {
  plane: 'core',
  domain: 'workspace',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CORE_WORKSPACE_FOREIGN_ACTIVITY_GRANTS.host],
} as const;

export const CORE_WORKSPACE_FOREIGN_ACTIVITY_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.workspace.foreignActivity.get': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      params: CoreWorkspaceForeignActivityGetParamsSchema,
      result: CoreWorkspaceForeignActivityProjectionSchema,
      error: CoreWorkspaceForeignActivityErrorSchema,
    }),
  });

export const CORE_WORKSPACE_FOREIGN_ACTIVITY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.foreignActivity.sync': defineCanopyInstruction({
      ...BASE,
      idempotency: 'none',
      params: CoreWorkspaceForeignActivitySyncParamsSchema,
      result: CoreWorkspaceForeignActivitySyncResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(CORE_WORKSPACE_FOREIGN_ACTIVITY_ERROR_CODES).optional(),
      }),
    }),
  });

export const CORE_WORKSPACE_FOREIGN_ACTIVITY_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.workspace.foreignActivity.events': defineCanopyStream({
      ...BASE,
      idempotency: 'inherent',
      params: CoreWorkspaceForeignActivityEventsParamsSchema,
      openResult: CoreWorkspaceForeignActivityEventsOpenResultSchema,
      item: CoreWorkspaceForeignActivityProjectionSchema,
      end: CoreWorkspaceForeignActivityEventsEndSchema,
      error: CoreWorkspaceForeignActivityErrorSchema,
    }),
  });
