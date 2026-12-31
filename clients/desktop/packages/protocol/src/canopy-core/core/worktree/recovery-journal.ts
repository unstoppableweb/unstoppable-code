import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN,
  LifecycleJournalUnreadableEntrySchema,
} from '../../../remote-control/shell/lifecycle-journal';

/**
 * Worktree recovery journal grants (CAN-9912): `read` is granted to a proven
 * leased desktop peer (`peer && window === null`); `write` is held by the
 * daemon's proven owner connection alone.
 */
export const WORKTREE_RECOVERY_JOURNAL_GRANTS = {
  read: 'core.worktree.recovery.journal.read',
  write: 'core.worktree.recovery.journal.write',
} as const;

export const CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS = {
  workspaceIdMaxLength: 256,
  worktreeIdMaxLength: 256,
  projectNameMaxLength: 512,
  worktreeNameMaxLength: 512,
  worktreeCreatedAtMaxLength: 128,
  identityMaxLength: 512,
} as const;

export const CoreWorktreeRecoveryJournalReadParamsSchema = z.strictObject({});
export type CoreWorktreeRecoveryJournalReadParams = z.output<
  typeof CoreWorktreeRecoveryJournalReadParamsSchema
>;

export const CoreWorktreeRecoveryJournalReadEntryMatchSchema =
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('project'),
      workspaceId: z
        .string()
        .min(1)
        .max(CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.workspaceIdMaxLength),
      projectName: z
        .string()
        .max(CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.projectNameMaxLength),
    }),
    z.strictObject({
      kind: z.literal('worktree'),
      workspaceId: z
        .string()
        .min(1)
        .max(CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.workspaceIdMaxLength),
      worktreeId: z
        .string()
        .min(1)
        .max(CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.worktreeIdMaxLength),
      projectName: z
        .string()
        .max(CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.projectNameMaxLength),
      worktreeName: z
        .string()
        .max(CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.worktreeNameMaxLength),
      /** Worktree creation timestamp for Electron tombstone filtering (preserves legacy empty string); stripped before shell projection. */
      worktreeCreatedAt: z
        .string()
        .max(
          CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.worktreeCreatedAtMaxLength,
        )
        .optional(),
    }),
  ]);
export type CoreWorktreeRecoveryJournalReadEntryMatch = z.output<
  typeof CoreWorktreeRecoveryJournalReadEntryMatchSchema
>;

export const CoreWorktreeRecoveryJournalReadEntrySchema = z.strictObject({
  name: LifecycleJournalUnreadableEntrySchema.shape.name,
  kind: LifecycleJournalUnreadableEntrySchema.shape.kind,
  identity: z
    .string()
    .min(1)
    .max(CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.identityMaxLength),
  identityVerified:
    LifecycleJournalUnreadableEntrySchema.shape.identityVerified,
  match: CoreWorktreeRecoveryJournalReadEntryMatchSchema.optional(),
});
export type CoreWorktreeRecoveryJournalReadEntry = z.output<
  typeof CoreWorktreeRecoveryJournalReadEntrySchema
>;

/**
 * Path-free inspection result for unreadable entries in
 * `w5/destructive-lifecycles` (CAN-9912). Electron main projects per-sender
 * display labels (`~/…` locally, `<data>/…` for Remote Control bridges) and
 * filters recently-removed worktree tombstones.
 */
export const CoreWorktreeRecoveryJournalReadResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({ status: z.literal('clear') }),
    z.strictObject({ status: z.literal('directory-unreadable') }),
    z.strictObject({
      status: z.literal('unreadable-entries'),
      entries: z
        .array(CoreWorktreeRecoveryJournalReadEntrySchema)
        .min(1)
        .max(100),
    }),
  ],
);
export type CoreWorktreeRecoveryJournalReadResult = z.output<
  typeof CoreWorktreeRecoveryJournalReadResultSchema
>;

const digest = z.string().regex(/^[0-9a-f]{64}$/);

export const CoreWorktreeRecoveryJournalWriteParamsSchema = z.strictObject({
  /** A hashed slot or `<operationId>.json` in w5/destructive-lifecycles. */
  name: z.string().regex(LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN),
  /** SHA-256 for put/remove. Null when absent or moving by identity. */
  expected: digest.nullable(),
  /** The writer's key for this change; a retry after a lost reply reuses it. */
  writeId: z.string().uuid(),
  change: z.discriminatedUnion('kind', [
    // The serialized version 1 record, written byte for byte.
    z.strictObject({
      kind: z.literal('put'),
      // A journal is a few KiB; the daemon bounds one record at 1 MiB.
      bytes: z
        .string()
        .min(2)
        .max(1024 * 1024),
    }),
    z.strictObject({ kind: z.literal('remove') }),
    z.strictObject({
      kind: z.literal('moveAside'),
      identity: z.string().min(1).max(512),
      /** Drain an uncertain move without initiating or repeating it. */
      settleOnly: z.literal(true).optional(),
    }),
  ]),
});
export type CoreWorktreeRecoveryJournalWriteParams = z.output<
  typeof CoreWorktreeRecoveryJournalWriteParamsSchema
>;

export const CoreWorktreeRecoveryJournalWriteResultSchema = z.strictObject({
  /** SHA-256 after put. Null for remove and identity-based moves. */
  digest: digest.nullable(),
  quarantinedName: z
    .string()
    .regex(
      /^[0-9]{8}T[0-9]{9}Z-[a-f0-9]{8}-([a-f0-9]{64}|[a-f0-9-]{36})\.json$/,
    )
    .optional(),
  refusal: z
    .strictObject({
      reason: z.enum([
        'changed',
        'missing',
        'readable',
        'unverifiable',
        'failed',
        'unconfirmed',
      ]),
      message: z.string(),
      reservationName: z.string().optional(),
    })
    .optional(),
});
export type CoreWorktreeRecoveryJournalWriteResult = z.output<
  typeof CoreWorktreeRecoveryJournalWriteResultSchema
>;

/**
 * `conflict`: the entry is not what the writer last saw, or is not a single
 * regular file. `invalid`: the name or record is not a version 1 journal
 * entry. Neither changed anything.
 */
export const CORE_WORKTREE_RECOVERY_JOURNAL_ERROR_CODES = [
  'core.worktree.recovery.journal.conflict',
  'core.worktree.recovery.journal.invalid',
] as const;

export const CoreWorktreeRecoveryJournalErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_WORKTREE_RECOVERY_JOURNAL_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

/**
 * The destructive lifecycle journal's desktop-peer inspection query (CAN-9912):
 * scans `w5/destructive-lifecycles` under shared access on core-daemon and
 * resolves best-effort project/worktree names from the W5 index and worktree
 * lists without exposing host paths. Bound to a live lease on the launching
 * desktop's proven peer connection; renderer windows and relays never hold the
 * grant.
 */
export const CORE_WORKTREE_RECOVERY_JOURNAL_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.worktree.recovery.journal.read': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [WORKTREE_RECOVERY_JOURNAL_GRANTS.read],
      params: CoreWorktreeRecoveryJournalReadParamsSchema,
      result: CoreWorktreeRecoveryJournalReadResultSchema,
      error: CoreWorktreeRecoveryJournalErrorSchema,
    }),
  });

/**
 * The destructive lifecycle journal's one writer (CAN-9912 D3-3a,
 * CAN-10006): Electron main still runs archive and delete, and saves each
 * step's journal here before and after its effect. Owner only and bound to
 * the owner's lease: no interface profile caller holds the grant.
 */
export const CORE_WORKTREE_RECOVERY_JOURNAL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.worktree.recovery.journal.write': defineCanopyInstruction({
      plane: 'core',
      domain: 'worktree',
      version: 2,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [WORKTREE_RECOVERY_JOURNAL_GRANTS.write],
      params: CoreWorktreeRecoveryJournalWriteParamsSchema,
      result: CoreWorktreeRecoveryJournalWriteResultSchema,
      error: CoreWorktreeRecoveryJournalErrorSchema,
    }),
  });
