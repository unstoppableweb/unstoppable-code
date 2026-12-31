import { MemoryConsolidationMetricsSchema } from '../../../local-memory/metrics';
import { z } from 'zod';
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
import {
  MemoryProjectIdSchema,
  MemoryAccountIdSchema,
  MemoryConflictReasonSchema,
  MemoryDeviceRegisterRequestSchema,
  MemoryDocumentPathSchema,
  MemoryNoteFileKeySchema,
  MemoryNoteIdSchema,
  MemoryRevisionKindSchema,
  MemoryScopeRefSchema,
  MemoryUlidSchema,
} from '../../../memory-sync';

// Only the verified desktop peer may control the account. Ordinary memory
// tools (including delegated tools) never receive this grant.
export const MEMORY_SYNC_GRANT = 'core.memory.sync';
const syncError = inherentOperationErrorSchema([
  'core.memory.scopeUnavailable',
]);
const mode = z.enum(['sync', 'device_only']);
const count = z.int().nonnegative();
const revision = z.int().positive();
const workspace = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_-]+$/);
const settings = z.strictObject({
  enabled: z.boolean(),
  userScope: mode,
  defaultProjectScope: mode,
  serverConsolidation: z.enum(['allowed', 'disallowed']),
});
const conflict = z.strictObject({
  path: MemoryDocumentPathSchema,
  detectedAt: z.string(),
  reason: MemoryConflictReasonSchema,
  merged: z.boolean(),
});
const version = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), text: z.string() }),
  z.strictObject({ kind: z.literal('deleted') }),
  z.strictObject({ kind: z.literal('not_text') }),
]);
const state = z.strictObject({
  availability: z.enum(['signed_out', 'not_offered', 'available']),
  connection: z
    .enum([
      'starting',
      'running',
      'standby',
      'paused',
      'unavailable',
      'update_required',
      'stopped',
    ])
    .nullable(),
  settings: settings
    .extend({ serverConsolidationAvailable: z.boolean() })
    .nullable(),
  user: z
    .strictObject({
      state: z.enum([
        'syncing',
        'paused',
        'device_only',
        'repair_needed',
        'deleted_in_cloud',
        'needs_first_enable',
        'merging',
        'not_started',
      ]),
      lastSyncedAt: z.string().nullable(),
      waitingToSend: count,
      keptOnDevice: count,
      conflicts: z.array(conflict),
      preMergeRevision: revision.nullable(),
      problem: z.string().nullable(),
    })
    .nullable(),
  projects: z.array(
    z.strictObject({
      workspaceId: workspace,
      mode: mode.nullable(),
      state: z.enum(['sync', 'device_only', 'stopped']),
      reason: z
        .enum(['private_memory', 'detached', 'moved', 'kept_on_device'])
        .nullable(),
      changeable: z.boolean(),
      needsFirstEnable: z.boolean(),
    }),
  ),
  deviceLabel: z.string().nullable(),
});
const failure = z.strictObject({ ok: z.literal(false), code: z.string() });
const result = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    state,
    refusedNotes: count.optional(),
  }),
  failure.extend({ state }),
]);
const documents = z.array(
  z.strictObject({ path: MemoryDocumentPathSchema, content: z.string() }),
);
const preview = z.discriminatedUnion('ok', [
  failure,
  z.strictObject({
    ok: z.literal(true),
    preview: z.strictObject({
      previewId: MemoryUlidSchema,
      kind: z.enum(['upload', 'merge', 'keep']),
      cloud: documents,
      device: documents,
      result: documents,
      deviceNotes: count,
      keptOnDevice: count,
      skipped: count,
      skippedNotText: count,
      tooLargeAsNotes: count,
    }),
  }),
]);
const history = z.discriminatedUnion('ok', [
  failure,
  z.strictObject({
    ok: z.literal(true),
    nextBefore: revision.nullable(),
    currentRevision: count,
    revisions: z.array(
      z.strictObject({
        revision,
        kind: MemoryRevisionKindSchema,
        committedAt: z.string(),
        author: z.discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('computer'), name: z.string() }),
          z.strictObject({ kind: z.literal('cloud') }),
          z.strictObject({ kind: z.literal('web') }),
        ]),
        changedDocuments: count,
        consumedNotes: count,
        restoredFromRevision: revision.nullable(),
      }),
    ),
  }),
]);

// The desktop resolves these identities under its own data root. A retired
// copy may still serve reads until first enable has successfully committed.
const replica = z.strictObject({
  scope: MemoryScopeRefSchema,
  workspaceId: workspace.optional(),
  folderProjectId: MemoryProjectIdSchema.optional(),
  retired: z
    .string()
    .max(255)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
    .nullable(),
});
const snapshot = z.strictObject({
  state,
  accountId: MemoryAccountIdSchema.nullable(),
  replicas: z.array(replica),
});
const query = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
const command = z.strictObject({
  _meta: CanopyRequestMetadataSchema.optional(),
});
const account = command.extend({ accountId: MemoryAccountIdSchema.nullable() });
const note = z.strictObject({
  fileKey: MemoryNoteFileKeySchema,
  content: z.string().max(1048576),
});
const locked = z.strictObject({ lockId: z.uuid() });
const effect = z.discriminatedUnion('kind', [
  locked.extend({
    kind: z.literal('queue'),
    change: z.discriminatedUnion('kind', [
      note.extend({ kind: z.literal('put') }),
      note.extend({
        kind: z.literal('replace'),
        previousContent: z.string().max(1048576),
      }),
      note.extend({ kind: z.literal('tombstone') }),
    ]),
  }),
  locked.extend({ kind: z.literal('settle') }),
  locked.extend({ kind: z.literal('drop'), noteId: MemoryNoteIdSchema }),
  z.strictObject({ kind: z.literal('changed') }),
  z.strictObject({
    kind: z.literal('usage'),
    counts: z.array(z.tuple([z.string().max(512), count])).max(10000),
    usedAt: z.iso.datetime(),
  }),
  z.strictObject({
    kind: z.literal('consolidate'),
    reason: z.enum(['scheduled', 'manual']),
  }),
  // Ends the replica's running consolidation before it commits: the desktop
  // scheduler's run was cancelled (a turn started, memory turned off).
  z.strictObject({ kind: z.literal('cancel') }),
]);
const changeResult = z.strictObject({
  status: z.enum([
    'ok',
    'unavailable',
    'too_large',
    'empty',
    'invalid',
    'cancelled',
    'failed',
    'success',
    'partial',
    'clean',
    'invalid-output',
  ]),
  reason: z.string().optional(),
  inputHash: z.string().optional(),
  metrics: MemoryConsolidationMetricsSchema.optional(),
  notice: z.literal('index-clipped').optional(),
  linkHealth: z
    .strictObject({
      unresolvedLinks: z.array(
        z.strictObject({ source: z.string(), target: z.string() }),
      ),
      orphanTopics: z.array(z.string()),
      pendingRepairCount: count.optional(),
    })
    .optional(),
});
export type SyncSnapshot = z.output<typeof snapshot>;
export type SyncChangeResult = z.output<typeof changeResult>;
export type SyncReplica = z.output<typeof replica>;
export type SyncEffect = z.output<typeof effect>;
export type SyncDevice = z.output<
  typeof MemoryDeviceRegisterRequestSchema.shape.device
>;
export type SyncState = z.output<typeof state>;
export type SyncControlResult = z.output<typeof result>;
export type SyncConflict = z.output<typeof conflict> & {
  cloud: z.output<typeof version>;
  mine: z.output<typeof version>;
};
export type SyncHistory = z.output<typeof history>;
export type SyncPreview = z.output<typeof preview>;
export type SyncSettingsPatch = Partial<z.output<typeof settings>>;
export const CORE_MEMORY_SYNC_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.memory.sync.state.get': defineCanopyQuery({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      requiredGrants: ['core.memory.sync'],
      error: syncError,
      idempotency: 'inherent',
      params: query,
      result: snapshot,
    }),
    'core.memory.sync.conflict.get': defineCanopyQuery({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      requiredGrants: ['core.memory.sync'],
      error: syncError,
      idempotency: 'inherent',
      params: query.extend({
        accountId: MemoryAccountIdSchema.nullable(),
        path: MemoryDocumentPathSchema,
      }),
      result: conflict.extend({ cloud: version, mine: version }).nullable(),
    }),
    'core.memory.sync.history.list': defineCanopyQuery({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      requiredGrants: ['core.memory.sync'],
      error: syncError,
      idempotency: 'inherent',
      params: query.extend({
        accountId: MemoryAccountIdSchema.nullable(),
        before: revision.nullable(),
      }),
      result: history,
    }),
  },
);
export const CORE_MEMORY_SYNC_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.memory.sync.settings.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      requiredGrants: ['core.memory.sync'],
      error: syncError,
      idempotency: 'none',
      params: account.extend({
        patch: settings
          .partial()
          .refine((value) => Object.keys(value).length > 0),
      }),
      result: result,
    }),
    'core.memory.sync.merge.preview': defineCanopyInstruction({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      requiredGrants: ['core.memory.sync'],
      error: syncError,
      idempotency: 'none',
      params: account.extend({ workspaceId: workspace.optional() }),
      result: preview,
    }),
    'core.memory.sync.merge.apply': defineCanopyInstruction({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      requiredGrants: ['core.memory.sync'],
      error: syncError,
      idempotency: 'none',
      params: account.extend({
        workspaceId: workspace.optional(),
        previewId: MemoryUlidSchema,
      }),
      result: result,
    }),
    'core.memory.sync.conflict.resolve': defineCanopyInstruction({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      requiredGrants: ['core.memory.sync'],
      error: syncError,
      idempotency: 'none',
      params: account.extend({
        path: MemoryDocumentPathSchema,
        action: z.enum(['restore', 'dismiss']),
      }),
      result: result,
    }),
    'core.memory.sync.restore': defineCanopyInstruction({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      requiredGrants: ['core.memory.sync'],
      error: syncError,
      idempotency: 'none',
      params: account.extend({ revision }),
      result: result,
    }),
    'core.memory.sync.cloud.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      requiredGrants: ['core.memory.sync'],
      error: syncError,
      idempotency: 'none',
      params: account.extend({ confirmed: z.literal(true) }),
      result: result,
    }),
    'core.memory.sync.project.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      requiredGrants: ['core.memory.sync'],
      error: syncError,
      idempotency: 'none',
      params: account.extend({
        workspaceId: workspace,
        keepOnThisComputer: z.boolean(),
      }),
      result: result,
    }),
    'core.memory.sync.refresh': defineCanopyInstruction({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      requiredGrants: ['core.memory.sync'],
      error: syncError,
      idempotency: 'none',
      params: command.extend({ reason: z.enum(['resume', 'bindings']) }),
      result: z.strictObject({}),
    }),
    'core.memory.sync.replica.change': defineCanopyInstruction({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      requiredGrants: ['core.memory.sync'],
      error: syncError,
      idempotency: 'none',
      params: command.extend({
        accountId: MemoryAccountIdSchema,
        replica,
        effect,
      }),
      result: changeResult,
    }),
  });
export const CORE_MEMORY_SYNC_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.memory.sync.events': defineCanopyStream({
      plane: 'core',
      domain: 'memory',
      version: 1,
      placement: 'core-only',
      requiredGrants: ['core.memory.sync'],
      error: syncError,
      idempotency: 'inherent',
      params: query.extend({
        device: MemoryDeviceRegisterRequestSchema.shape.device.pick({
          deviceId: true,
          installationGeneration: true,
          appVersion: true,
        }),
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      openResult: z.strictObject({
        subscriptionId: z.string(),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('changed') }),
        z.strictObject({
          kind: z.literal('retry'),
          workspaceId: workspace.optional(),
          delayMs: count,
        }),
      ]),
      end: CanopyStreamEndSchema.extend({ error: syncError.nullable() }),
    }),
  },
);
