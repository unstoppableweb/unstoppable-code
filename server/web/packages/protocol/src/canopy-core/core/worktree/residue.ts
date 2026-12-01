import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { CanopyErrorPayloadSchema } from '../../errors';
import {
  hasHostAbsolutePath,
  isHostAbsolutePath,
} from '../workspace/host-paths';
import { CoreWorkspaceRecordsWorkspaceIdSchema } from '../workspaceRecords/registry';

const count = z.number().int().nonnegative();
export const CoreWorktreeResidueRootSchema = z.enum([
  'worktree-data',
  'chat-storage-v2',
  'chat-storage-manifests',
  'chats',
  'chat-journals',
  'chat-archives',
  'summaries',
  'cost',
  'attachments',
  'plans',
  'detected-plans',
  'script-runs',
  'split-maps',
  'chat-plugins',
  'browser-task-slots',
  'checkouts',
  'archived-containers',
  'browser-legacy-partitions',
]);
export const CoreWorktreeResidueClassSchema = z.enum([
  'active',
  'pending',
  'archived',
  'archive-attributed',
  'restore-residue',
  'orphan-name',
  'orphan-uuid',
  'orphan-checkout',
  'retired',
  'unclassified',
]);
export const CoreWorktreeResidueSourceStateSchema = z.enum([
  'ok',
  'absent',
  'partial',
  'unreadable',
  'recovery-pending',
  'oversized',
  'unsafe',
]);
export const CoreWorktreeResidueSourceSchema = z.strictObject({
  state: CoreWorktreeResidueSourceStateSchema,
  records: count,
  issues: count,
});
export const CoreWorktreeResidueReasonSchema = z.enum([
  'not-a-key',
  'case-alias',
  'unsafe-entry',
  'incarnation-mismatch',
  'owner-source-incomplete',
  'owners-changed-during-scan',
  'owners-not-revalidated',
  'recent',
  'possible-reservation',
  'restore-in-progress',
]);
export const CoreWorktreeResidueWarningCodeSchema = z.enum([
  'owner-source-incomplete',
  'recovery-pending',
  'owners-changed-during-scan',
  'entry-budget',
  'time-budget',
  'marker-budget',
  'marker-oversized',
  'unsafe-entry',
  'unsafe-root',
  'root-changed',
  'permission-denied',
  'vanished-during-scan',
  'ambiguous-owner',
  'case-alias',
  'result-truncated',
]);
/** The archive manifest fields the residue report reads; other fields pass through. */
export const CoreWorktreeResidueArchiveManifestSchema = z.looseObject({
  version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  id: z.string().min(1),
  projectId: z.string().min(1),
  name: z.string().min(1).optional(),
  kind: z.enum(['worktree', 'work-entry']),
  expiresAt: z.iso.datetime({ offset: true }),
  lockedAt: z.iso.datetime({ offset: true }).optional(),
  executionRestorePending: z.boolean().optional(),
  originalWorktree: z.record(z.string(), z.unknown()).optional(),
  restoredTo: z
    .object({
      kind: z.enum(['worktree', 'work-entry']),
      id: z.string().min(1),
      createdAt: z.string().optional(),
      restoredAt: z.string(),
    })
    .optional(),
});
/** A browser task slot record, as the browser profile writer stores it. */
export const CoreWorktreeResidueTaskSlotSchema = z.looseObject({
  schemaVersion: z.literal(1),
  scope: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('worktree'),
      projectId: z.string(),
      worktreeId: z.string(),
    }),
    z.object({
      kind: z.literal('cowork_work_entry'),
      workspaceId: z.string(),
      workEntryId: z.string(),
    }),
    z.object({
      kind: z.literal('app_advisor_work_entry'),
      workEntryId: z.string(),
    }),
  ]),
  ownerCreatedAt: z.string(),
  lifecycle: z.enum(['active', 'retirement_pending', 'retired']),
});

export const CORE_WORKTREE_RESIDUE_LIMITS = Object.freeze({
  entries: 5000,
  encodedBytes: 2 * 1024 * 1024,
  // A macOS name holds up to 255 Unicode characters, so up to 1020 UTF-8 bytes.
  nameBytes: 1024,
});
export const CoreWorktreeResidueParamsSchema = z.strictObject({
  workspaceId: CoreWorkspaceRecordsWorkspaceIdSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CoreWorktreeResidueEntrySchema = z
  .strictObject({
    root: CoreWorktreeResidueRootSchema,
    name: z.string().min(1).max(2048),
    nameEncoding: z.enum(['text', 'hex']),
    key: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]*$/)
      .max(256)
      .optional(),
    keyKind: z.enum([
      'uuid',
      'name',
      'checkout-name',
      'container-id',
      'slot-hash',
      'none',
    ]),
    kind: z.enum(['directory', 'file', 'symlink', 'other']),
    sidecar: z
      .enum([
        'staging',
        'backup',
        'dot-prefixed',
        'quarantine',
        'discard-aside',
        'other',
      ])
      .optional(),
    class: CoreWorktreeResidueClassSchema,
    reason: CoreWorktreeResidueReasonSchema.optional(),
    provenance: z.enum(['retained-archive', 'unknown']).optional(),
    containerState: z
      .enum([
        'live',
        'expired-on-disk',
        'restored-retained',
        'partially-restored',
        'incomplete',
        'unreadable',
      ])
      .optional(),
    alsoClaimedBy: z.array(CoreWorktreeResidueClassSchema).max(8).optional(),
    note: z.enum(['name-matches-row-display-name', 'case-alias']).optional(),
  })
  .refine(
    (entry) =>
      entry.nameEncoding === 'hex'
        ? /^(?:[a-f0-9]{2}){1,1024}$/.test(entry.name)
        : new TextEncoder().encode(entry.name).byteLength <= 255 &&
          !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(entry.name) &&
          !isHostAbsolutePath(entry.name) &&
          !entry.name.startsWith('hex:'),
    'Expected a safe text name or reversible lowercase hex',
  );
export const CoreWorktreeResidueCoverageSchema = z.strictObject({
  root: CoreWorktreeResidueRootSchema,
  state: z.enum(['scanned', 'absent', 'partial', 'unsafe', 'not-in-scope']),
  reason: z
    .enum([
      'entry-budget',
      'time-budget',
      'permission',
      'symlinked-root',
      'not-directory',
      'root-changed',
      'electron-session-root',
    ])
    .optional(),
  entries: count,
});
export const CoreWorktreeResidueResultSchema = z
  .strictObject({
    version: z.literal(1),
    workspaceId: CoreWorkspaceRecordsWorkspaceIdSchema,
    scannedAt: z.iso.datetime({ offset: true }),
    status: z.enum(['complete', 'incomplete']),
    rowsVia: z.literal('w5-capture'),
    owners: z.strictObject({
      rows: CoreWorktreeResidueSourceSchema,
      archives: CoreWorktreeResidueSourceSchema,
      journals: CoreWorktreeResidueSourceSchema,
      taskSlots: CoreWorktreeResidueSourceSchema,
    }),
    coverage: z.array(CoreWorktreeResidueCoverageSchema).max(32),
    entries: z
      .array(CoreWorktreeResidueEntrySchema)
      .max(CORE_WORKTREE_RESIDUE_LIMITS.entries),
    truncated: z.boolean(),
    totals: z.record(
      CoreWorktreeResidueClassSchema,
      z.strictObject({ entries: count }),
    ),
    warnings: z
      .array(
        z.strictObject({
          code: CoreWorktreeResidueWarningCodeSchema,
          root: CoreWorktreeResidueRootSchema.optional(),
        }),
      )
      .max(200),
  })
  .refine(
    (value) => !hasHostAbsolutePath(value),
    'Canonical results cannot contain host paths',
  )
  .refine(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value.entries)).byteLength <=
      CORE_WORKTREE_RESIDUE_LIMITS.encodedBytes,
    'Expected entries within the encoded-byte budget',
  );
export const CORE_WORKTREE_RESIDUE_ERROR_KINDS = {
  'core.worktree.residue.workspaceNotFound': 'not_found',
  'core.worktree.residue.unsupportedWorkspace': 'failed_precondition',
  'core.worktree.residue.unsafeRoot': 'failed_precondition',
  'core.worktree.residue.confinementUnavailable': 'failed_precondition',
} as const;
export const CoreWorktreeResidueErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.worktree.residue.workspaceNotFound',
      'core.worktree.residue.unsupportedWorkspace',
      'core.worktree.residue.unsafeRoot',
      'core.worktree.residue.confinementUnavailable',
    ])
    .optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});
// Admission only: only the daemon composes a handler, not CANOPY_* registries.
export const CORE_WORKTREE_RESIDUE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.worktree.residue.get': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.worktree.read'],
      params: CoreWorktreeResidueParamsSchema,
      result: CoreWorktreeResidueResultSchema,
      error: CoreWorktreeResidueErrorSchema,
    }),
  });
export type CoreWorktreeResidueParams = z.input<
  typeof CoreWorktreeResidueParamsSchema
>;
export type CoreWorktreeResidueResult = z.output<
  typeof CoreWorktreeResidueResultSchema
>;
export type CoreWorktreeResidueEntry = z.output<
  typeof CoreWorktreeResidueEntrySchema
>;
export type CoreWorktreeResidueRoot = z.output<
  typeof CoreWorktreeResidueRootSchema
>;
export type CoreWorktreeResidueClass = z.output<
  typeof CoreWorktreeResidueClassSchema
>;
export type CoreWorktreeResidueSource = z.output<
  typeof CoreWorktreeResidueSourceSchema
>;
export type CoreWorktreeResidueSourceState = CoreWorktreeResidueSource['state'];
export type CoreWorktreeResidueCoverage = z.output<
  typeof CoreWorktreeResidueCoverageSchema
>;
export type CoreWorktreeResidueWarning =
  CoreWorktreeResidueResult['warnings'][number];
export type CoreWorktreeResidueErrorCode =
  keyof typeof CORE_WORKTREE_RESIDUE_ERROR_KINDS;
