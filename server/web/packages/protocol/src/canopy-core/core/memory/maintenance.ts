import { z } from 'zod';

import { MemoryConsolidationMetricsSchema } from '../../../local-memory/metrics';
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
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { ExplorerMemoryTargetSchema } from './explorer';
import { MEMORY_GRANTS } from './operations';

const ID = z.string().min(1).max(512);
const TIMESTAMP = z.string().min(1).max(64);
/** An opaque tag: an equal tag means the same state. Compare for equality only. */
const TAG = z.string().min(1).max(128);

/** Whose memory: the user's own, or one named project's. */
export const MemoryTargetSchema = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('user') }),
  z.strictObject({ scope: z.literal('workspace'), workspaceId: ID }),
]);
export type MemoryTarget = z.output<typeof MemoryTargetSchema>;

export const MemoryConsolidationStatusSchema = z.strictObject({
  pendingNotes: z.number().int().nonnegative(),
  running: z.boolean(),
  lastRunAt: TIMESTAMP.nullable(),
  lastResult: z.enum(['success', 'skipped', 'failed', 'cancelled']).nullable(),
  lastReason: z.string().nullable(),
  lastConsolidatedAt: TIMESTAMP.nullable(),
});
export type MemoryConsolidationStatus = z.output<
  typeof MemoryConsolidationStatusSchema
>;

export const MemoryConsolidationStatusGetParamsSchema = z.strictObject({
  target: ExplorerMemoryTargetSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type MemoryConsolidationStatusGetParams = z.output<
  typeof MemoryConsolidationStatusGetParamsSchema
>;

export const MemoryConsolidationStatusGetResultSchema =
  MemoryConsolidationStatusSchema.extend({
    rebuilding: z.boolean(),
    metrics: MemoryConsolidationMetricsSchema.nullable(),
  });
export type MemoryConsolidationStatusGetResult = z.output<
  typeof MemoryConsolidationStatusGetResultSchema
>;

/**
 * Revision 2 of `core.memory.consolidation.run`, `.rebuild` and
 * `.status.get` (CAN-9910 PR2, protocol rule 5): the runtime serves the
 * signed-in account's replica, and takes `botGateGeneration`. Desktop main
 * sends a replica or Bot scope only to a runtime that advertises it.
 */
export const CORE_MEMORY_CONSOLIDATION_REPLICA_SCHEMA_REVISION = 2;

export const MemoryConsolidationRunParamsSchema = z.strictObject({
  /** User, project or device-local Bot memory (CAN-9910 M-Bot). */
  target: ExplorerMemoryTargetSchema,
  // Revision 2: a desktop Bot run binds to the acknowledged Labs generation,
  // which the daemon confirms with the owner before each commit.
  botGateGeneration: z.uuid().optional(),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});
export type MemoryConsolidationRunParams = z.output<
  typeof MemoryConsolidationRunParamsSchema
>;

export const MemorySnapshotListParamsSchema = z.strictObject({
  /** User, project or device-local Bot memory (CAN-9910 M-Bot). */
  target: ExplorerMemoryTargetSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const MemorySnapshotListResultSchema = z.strictObject({
  /** The scope's current memory, which a rebuild or restore must name. */
  revision: TAG,
  snapshots: z.array(
    z.strictObject({
      snapshotId: ID,
      createdAt: TIMESTAMP,
      reason: z.enum(['consolidation', 'rebuild', 'restore', 'sync']),
      topicCount: z.number().int().nonnegative(),
    }),
  ),
});
export type MemorySnapshotListResult = z.output<
  typeof MemorySnapshotListResultSchema
>;

export const MemoryConsolidationRebuildParamsSchema = z.strictObject({
  /** User, project or device-local Bot memory (CAN-9910 M-Bot). */
  target: ExplorerMemoryTargetSchema,
  botGateGeneration: z.uuid().optional(),
  expectedRevision: TAG,
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});
export type MemoryConsolidationRebuildParams = z.output<
  typeof MemoryConsolidationRebuildParamsSchema
>;

export const MemoryConsolidationRebuildResultSchema = z.strictObject({
  status: z.enum(['completed', 'stopped', 'failed', 'skipped']),
  reason: z.string().nullable(),
  snapshotId: ID.nullable(),
  restoredInboxNotes: z.number().int().nonnegative(),
  restoredImports: z.number().int().nonnegative(),
  runs: z.number().int().nonnegative(),
  consolidation: MemoryConsolidationStatusSchema,
});
export type MemoryConsolidationRebuildResult = z.output<
  typeof MemoryConsolidationRebuildResultSchema
>;

export const MemorySnapshotRestoreParamsSchema = z.strictObject({
  /** User, project or device-local Bot memory (CAN-9910 M-Bot). */
  target: ExplorerMemoryTargetSchema,
  // A desktop Bot restore binds to the acknowledged Labs generation. The
  // daemon confirms it with the owner before each commit (CAN-9910).
  botGateGeneration: z.uuid().optional(),
  snapshotId: ID,
  expectedRevision: TAG,
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});

export const MemorySnapshotRestoreResultSchema = z.strictObject({
  status: z.enum(['restored', 'skipped']),
  reason: z.string().nullable(),
  previousSnapshotId: ID.nullable(),
});
export type MemorySnapshotRestoreResult = z.output<
  typeof MemorySnapshotRestoreResultSchema
>;

const ImportScopeSchema = z.strictObject({
  /** The project whose repositories are read; without it, every project's user memory. */
  workspaceId: ID.optional(),
});

export const MemoryImportSourcesListParamsSchema = ImportScopeSchema.extend({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const MemoryImportSourcesListResultSchema = z.strictObject({
  /** The exact source files, which an import must name. */
  digest: TAG,
  sources: z.array(
    z.strictObject({
      tool: z.enum(['claude-code', 'codex']),
      /** The file as its tool's memory folder names it; never a host path. */
      label: z.string().min(1).max(1024),
    }),
  ),
});
export type MemoryImportSourcesListResult = z.output<
  typeof MemoryImportSourcesListResultSchema
>;

export const MemoryImportExternalParamsSchema = ImportScopeSchema.extend({
  expectedSourcesDigest: TAG,
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});

export const MemoryImportExternalResultSchema = z.strictObject({
  disabled: z.boolean(),
  staged: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  deferred: z.number().int().nonnegative(),
  errors: z.array(z.string()),
});
export type MemoryImportExternalResult = z.output<
  typeof MemoryImportExternalResultSchema
>;

/**
 * The trusted trigger for an import nobody confirmed file by file
 * (CAN-9905): Electron main's startup run, a project opening, and the
 * Settings button. Only the launching desktop's proven peer holds it; a
 * window or an agent action, which may confirm an import, never does.
 */
export const MEMORY_IMPORT_AUTOMATIC_GRANT = 'core.memory.import.automatic';

const KEYED_META = CanopyRequestMetadataSchema.extend({ idempotencyKey: ID });

export const MemoryImportAutomaticParamsSchema = z.discriminatedUnion(
  'trigger',
  [
    /** Every project's user memory and Codex's, each source once a day. */
    z.strictObject({ trigger: z.literal('startup'), _meta: KEYED_META }),
    /** One project's own memory, each source once a day. */
    z.strictObject({
      trigger: z.literal('workspace'),
      workspaceId: ID,
      _meta: KEYED_META,
    }),
    /** Settings' import: what a manual import of the scope reads, now. */
    z.strictObject({
      trigger: z.literal('settings'),
      workspaceId: ID.optional(),
      _meta: KEYED_META,
    }),
  ],
);
export type MemoryImportAutomaticParams = z.output<
  typeof MemoryImportAutomaticParamsSchema
>;

export const MemoryImportAutomaticResultSchema =
  MemoryImportExternalResultSchema.extend({
    /** Each memory the run staged into, once. */
    changed: z.array(MemoryTargetSchema),
    /** Each memory holding staged imports a consolidation has not taken. */
    rearm: z.array(MemoryTargetSchema),
  });
export type MemoryImportAutomaticResult = z.output<
  typeof MemoryImportAutomaticResultSchema
>;

const BASE = {
  plane: 'core',
  domain: 'memory',
  version: 1,
  placement: 'core-only',
} as const;

const TARGET_CODES = ['core.memory.workspace.notFound'] as const;

// Served by the desktop dispatcher over Electron main's local memory store
// (CAN-6005), with the core.memory reads and saves. On macOS and Linux the
// daemon also serves core.memory.snapshot.list to main's own windows for
// memory stored on this device (CAN-9056); the web core serves none of them.
export const CORE_MEMORY_MAINTENANCE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.memory.snapshot.list': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [MEMORY_GRANTS.read],
      params: MemorySnapshotListParamsSchema,
      result: MemorySnapshotListResultSchema,
      error: inherentOperationErrorSchema(TARGET_CODES),
    }),
    'core.memory.import.sources.list': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [MEMORY_GRANTS.read],
      params: MemoryImportSourcesListParamsSchema,
      result: MemoryImportSourcesListResultSchema,
      error: inherentOperationErrorSchema(TARGET_CODES),
    }),
  });

// Served by the core-daemon for Electron main's windows on macOS, Linux and
// Windows (CAN-9910 M2a); Electron main keeps the in-process fallback for bot
// scope, account replicas, an unreachable daemon, a lapsed lease, and a daemon
// without the operation. The web core does not serve it.
export const CORE_MEMORY_CONSOLIDATION_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.memory.consolidation.status.get': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [MEMORY_GRANTS.read],
      params: MemoryConsolidationStatusGetParamsSchema,
      result: MemoryConsolidationStatusGetResultSchema,
      error: inherentOperationErrorSchema([
        ...TARGET_CODES,
        'core.memory.entry.notFound',
      ]),
    }),
  });

export const CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.memory.consolidation.run': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [MEMORY_GRANTS.write],
      params: MemoryConsolidationRunParamsSchema,
      result: MemoryConsolidationStatusSchema,
      error: keyedOperationErrorSchema(TARGET_CODES),
    }),
    'core.memory.consolidation.rebuild': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [MEMORY_GRANTS.write],
      params: MemoryConsolidationRebuildParamsSchema,
      result: MemoryConsolidationRebuildResultSchema,
      error: keyedOperationErrorSchema([
        ...TARGET_CODES,
        'core.memory.revisionConflict',
      ]),
    }),
    'core.memory.snapshot.restore': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [MEMORY_GRANTS.write],
      params: MemorySnapshotRestoreParamsSchema,
      result: MemorySnapshotRestoreResultSchema,
      error: keyedOperationErrorSchema([
        ...TARGET_CODES,
        'core.memory.entry.notFound',
        'core.memory.revisionConflict',
      ]),
    }),
    'core.memory.import.external': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [MEMORY_GRANTS.write],
      params: MemoryImportExternalParamsSchema,
      result: MemoryImportExternalResultSchema,
      error: keyedOperationErrorSchema([
        ...TARGET_CODES,
        'core.memory.import.sourcesChanged',
      ]),
    }),
  });

// Served by the core-daemon only, for the launching desktop's proven peer
// (CAN-9905); Electron main's dispatcher never serves it.
export const CORE_MEMORY_IMPORT_AUTOMATIC_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.memory.import.automatic': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [MEMORY_IMPORT_AUTOMATIC_GRANT],
      params: MemoryImportAutomaticParamsSchema,
      result: MemoryImportAutomaticResultSchema,
      error: keyedOperationErrorSchema(TARGET_CODES),
    }),
  });
