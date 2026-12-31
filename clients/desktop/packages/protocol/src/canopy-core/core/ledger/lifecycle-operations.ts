import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { LedgerQueryErrorSchema } from './operations';
import { LedgerContainerSchema } from './schemas';

const InstantSchema = z.string().min(1).max(64);
const HostIdSchema = z.string().min(1).max(256);

export const LedgerIncarnationSchema = z.strictObject({
  container: LedgerContainerSchema,
  containerCreatedAt: InstantSchema,
});
export type LedgerIncarnation = z.output<typeof LedgerIncarnationSchema>;

export const LedgerWorkspaceCaptureSchema = z.strictObject({
  incarnations: z.array(LedgerIncarnationSchema).max(10_000),
});

const ArchivedKindSchema = z.enum(['worktree', 'work-entry']);

export const LedgerArchivedManifestSchema = z.strictObject({
  kind: ArchivedKindSchema,
  id: HostIdSchema,
  projectId: HostIdSchema,
  createdAt: InstantSchema,
  originalWorktree: z
    .strictObject({
      uuid: HostIdSchema,
      storageKey: HostIdSchema.optional(),
    })
    .optional(),
  restoredTo: z
    .strictObject({
      kind: ArchivedKindSchema,
      id: HostIdSchema,
      createdAt: InstantSchema.optional(),
    })
    .optional(),
});

export const LedgerLifecycleNoticeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('archived'),
    incarnation: LedgerIncarnationSchema,
    retained: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('restored'),
    archived: LedgerIncarnationSchema,
    restored: LedgerIncarnationSchema,
  }),
  z.strictObject({
    kind: z.enum(['moved', 'moveDiscarded']),
    from: LedgerIncarnationSchema,
    to: LedgerIncarnationSchema,
  }),
  z.strictObject({
    kind: z.literal('purged'),
    incarnation: LedgerIncarnationSchema,
  }),
  z.strictObject({
    kind: z.literal('removedExternally'),
    container: LedgerContainerSchema,
    containerCreatedAt: InstantSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal('workspaceDeleted'),
    capture: LedgerWorkspaceCaptureSchema,
  }),
]);
export type LedgerLifecycleNotice = z.output<
  typeof LedgerLifecycleNoticeSchema
>;

const SessionEndActorSchema = z.strictObject({
  kind: z.enum(['chat', 'managed_delegation', 'pipeline_agent']),
  originKey: HostIdSchema,
});

export const LedgerSessionEndSchema = z.strictObject({
  target: z.strictObject({ projectId: HostIdSchema, worktreeId: HostIdSchema }),
  actor: SessionEndActorSchema,
  recipient: z.union([
    z.strictObject({ kind: z.literal('user') }),
    SessionEndActorSchema,
  ]),
  reason: z.enum([
    'delegate_settled',
    'pipeline_step_finished',
    'chat_archived',
  ]),
  transitionKey: HostIdSchema,
  transitionAt: InstantSchema,
  runGeneration: z.number().int().nonnegative().optional(),
});

export const LedgerSyncFactsSchema = z.strictObject({
  deviceId: HostIdSchema.nullable(),
  installationGeneration: z.number().int().nonnegative().nullable(),
  summaries: z.enum(['off', 'private', 'team', 'organization']),
  summariesProhibited: z.boolean(),
  lapsedOrganizationIds: z.array(HostIdSchema).max(1_000),
  fastTiming: z.boolean().optional(),
});
export type LedgerSyncFacts = z.output<typeof LedgerSyncFactsSchema>;

export const LedgerSyncControlSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('enable'),
    enabled: z.boolean(),
    facts: LedgerSyncFactsSchema.optional(),
  }),
  z.strictObject({ action: z.literal('facts'), facts: LedgerSyncFactsSchema }),
  z.strictObject({ action: z.enum(['request', 'stop']) }),
  z.strictObject({
    action: z.literal('rebindGuest'),
    fromAccountId: HostIdSchema,
    toAccountId: HostIdSchema,
  }),
]);
export type LedgerSyncControl = z.output<typeof LedgerSyncControlSchema>;

export const LedgerSyncControlOrderSchema = z.strictObject({
  epoch: HostIdSchema,
  seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type LedgerSyncControlOrder = z.output<
  typeof LedgerSyncControlOrderSchema
>;

export const LEDGER_SYNC_CONTROL_ORDER_SCHEMA_REVISION = 2;

export const LEDGER_LIFECYCLE_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.ledger.sync.control': LEDGER_SYNC_CONTROL_ORDER_SCHEMA_REVISION,
};

const KeyedMetaSchema = CanopyRequestMetadataSchema.required({
  idempotencyKey: true,
});
const AcceptedSchema = z.strictObject({ accepted: z.literal(true) });

export const LEDGER_LIFECYCLE_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.ledger.workspace.capture': defineCanopyQuery({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'inherent',
      params: z.strictObject({
        workspaceId: HostIdSchema,
        archivedManifests: z.array(LedgerArchivedManifestSchema).max(10_000),
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({
        capture: LedgerWorkspaceCaptureSchema.nullable(),
      }),
    }),
  },
);

export const LEDGER_LIFECYCLE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.ledger.lifecycle.notify': defineCanopyInstruction({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'keyed',
      params: z.strictObject({
        notice: LedgerLifecycleNoticeSchema,
        _meta: KeyedMetaSchema,
      }),
      result: AcceptedSchema,
    }),
    'core.ledger.intent.record': defineCanopyInstruction({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'keyed',
      params: z.strictObject({
        kind: z.enum(['rebind', 'move']),
        from: LedgerIncarnationSchema,
        to: LedgerIncarnationSchema,
        waitMs: z.number().int().positive().max(60_000).optional(),
        _meta: KeyedMetaSchema,
      }),
      result: z.strictObject({
        recording: z.enum(['recorded', 'not_needed', 'not_durable']),
      }),
    }),
    'core.ledger.lifecycle.reconcile': defineCanopyInstruction({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'keyed',
      params: z.strictObject({ _meta: KeyedMetaSchema }),
      result: z.strictObject({ outcome: z.enum(['settled', 'incomplete']) }),
    }),
    'core.ledger.session.ended': defineCanopyInstruction({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'keyed',
      params: z.strictObject({
        transition: LedgerSessionEndSchema,
        _meta: KeyedMetaSchema,
      }),
      result: z.strictObject({
        outcome: z.enum(['recorded', 'not_needed', 'failed']),
      }),
    }),
    'core.ledger.sync.control': defineCanopyInstruction({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'keyed',
      params: z.strictObject({
        control: LedgerSyncControlSchema,
        order: LedgerSyncControlOrderSchema.optional(),
        _meta: KeyedMetaSchema,
      }),
      result: AcceptedSchema,
    }),
  });
