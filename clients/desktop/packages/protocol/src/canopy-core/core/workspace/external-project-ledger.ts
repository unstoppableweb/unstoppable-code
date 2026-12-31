import { z } from 'zod';
import { boundedRecord } from '../../bounded-record';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  inherentOperationErrorSchema,
} from '../shared';

/** Launching desktop proven peer only (CAN-9912 L6). */
export const CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_GRANTS = {
  host: 'core.workspace.externalProjectLedger.host',
} as const;

/** Chats one import entry records at most; a batch past it is refused whole. */
export const CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_MAX_SESSIONS = 10_000;

/**
 * The code of a write refused because the ledger is full (an entry's chat
 * limit or the file's size limit). Only this code means "full"; any other
 * `resource_exhausted`, such as daemon backpressure, is not.
 */
export const CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_FULL_CODE =
  'core.workspace.externalProjectLedger.full';

const BAD = new Set(['__proto__', 'constructor', 'prototype']);
/** Covers legacy T3 thread ids, which have no upstream length cap. */
const VAL = z.string().min(1).max(4_096);
const KEY = VAL.refine((v) => !BAD.has(v), 'Forbidden ledger key.');
const ISO = z
  .string()
  .min(1)
  .max(64)
  .refine((v) => Number.isFinite(Date.parse(v)), 'Invalid ISO time.');
const Prov = z.enum(['claude', 'codex', 't3code', 'opencode']);
const SesBase = {
  chatId: VAL,
  worktreeId: VAL,
  backingProvider: z.enum(['claude', 'codex', 'opencode']).optional(),
  archived: z.boolean().optional(),
  aliasIds: z.array(VAL).max(64).optional(),
};
const Ses = z.strictObject({ ...SesBase, importedAt: ISO });
const Entry = z.strictObject({
  workspaceId: VAL,
  providers: z.array(Prov).max(16),
  importedAt: ISO,
  chatWorktreeId: VAL.optional(),
  sessions: boundedRecord(
    z.record(KEY, Ses),
    CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_MAX_SESSIONS,
  ),
});
const Ledger = z.strictObject({
  imports: boundedRecord(z.record(KEY, Entry), 5_000),
  lastScanAt: ISO.nullable(),
  inviteShownAt: ISO.nullable(),
});
const SesIn = z.strictObject({ sessionId: KEY, ...SesBase });
const Cursor = z.strictObject({
  /** Ledger content digest; a cursor from another generation is refused. */
  generation: z.string().min(1).max(128),
  importOffset: z.number().int().min(0),
  sessionOffset: z.number().int().min(0),
});
const Action = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('recordImport'),
    candidateId: KEY,
    workspaceId: VAL,
    providers: z.array(Prov).max(16),
    importedAt: ISO.optional(),
  }),
  z.strictObject({ kind: z.literal('removeImport'), candidateId: KEY }),
  z.strictObject({
    kind: z.literal('recordChatDestination'),
    candidateId: KEY,
    worktreeId: VAL,
    /** When main decided it; an older or replayed write never wins. */
    at: ISO,
  }),
  z.strictObject({
    kind: z.literal('recordSessionImports'),
    candidateId: KEY,
    sessions: z.array(SesIn).max(2_000),
    importedAt: ISO.optional(),
    /** Checks the batch against both ledger limits and writes nothing. */
    dryRun: z.literal(true).optional(),
  }),
  z.strictObject({ kind: z.literal('markScan'), at: ISO.optional() }),
  z.strictObject({ kind: z.literal('acknowledgeInvite'), at: ISO.optional() }),
]);
// The scan and transcript bytes stay on the desktop. Each step carries only
// the facts needed to decide the next host effect, or to commit its receipt.
const ImportAction = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('select'),
    candidateId: KEY,
    status: z.enum([
      'available',
      'already-tracked',
      'already-imported',
      'unavailable',
    ]),
    directory: z.boolean(),
    source: z.enum(['git', 'folder']),
    trackedWorkspaceId: VAL.optional(),
  }),
  z.strictObject({
    kind: z.literal('recordImport'),
    candidateId: KEY,
    workspaceId: VAL,
    missingWorkspaceId: VAL.optional(),
    workspaceType: z.enum(['single-repo', 'multi-repo', 'cowork']),
    providers: z.array(Prov).max(16),
    alreadyPresent: z.boolean(),
    importChats: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('recordSessionImports'),
    candidateId: KEY,
    workspaceId: VAL,
    sessions: z.array(SesIn).min(1).max(200),
    retryableSkips: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('finish'),
    candidateId: KEY,
    workspaceId: VAL,
    provisional: z.boolean(),
    alreadyPresent: z.boolean(),
    keptDestination: z.boolean(),
    unresolved: z.boolean(),
    failed: z.boolean(),
    retryableSkips: z.boolean(),
  }),
]);

const ImportResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('unavailable') }),
  z.strictObject({ kind: z.literal('missing') }),
  z.strictObject({
    kind: z.literal('register'),
    reuseWorkspaceId: VAL.optional(),
    trackedWorkspaceId: VAL.optional(),
    registration: z.enum(['repository-without-manifest', 'external-cowork']),
    alreadyPresent: z.boolean(),
  }),
  z.strictObject({ kind: z.literal('chats'), provisional: z.boolean() }),
  z.strictObject({
    kind: z.literal('done'),
    status: z.enum(['imported', 'skipped', 'failed']),
    retryable: z.boolean(),
  }),
]);
export type CoreExternalProjectImportAction = z.output<typeof ImportAction>;
export type CoreExternalProjectImportResult = z.output<typeof ImportResult>;

const ReadRes = z.strictObject({
  ledger: Ledger,
  nextCursor: Cursor.nullable(),
});
const MutRes = z.strictObject({
  changed: z.boolean(),
  lastScanAt: ISO.nullable(),
  inviteShownAt: ISO.nullable(),
});

export type CoreWorkspaceExternalProjectImportedSession = z.output<typeof Ses>;
export type CoreWorkspaceExternalProjectLedgerEntry = z.output<typeof Entry>;
export type CoreWorkspaceExternalProjectLedger = z.output<typeof Ledger>;
export type CoreWorkspaceExternalProjectSessionImport = z.output<typeof SesIn>;
export type CoreWorkspaceExternalProjectLedgerReadCursor = z.output<
  typeof Cursor
>;
export type CoreWorkspaceExternalProjectLedgerAction = z.output<typeof Action>;
export type CoreWorkspaceExternalProjectLedgerReadResult = z.output<
  typeof ReadRes
>;
export type CoreWorkspaceExternalProjectLedgerMutateResult = z.output<
  typeof MutRes
>;

const BASE = {
  plane: 'core',
  domain: 'workspace',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_GRANTS.host],
} as const;
const C1 = 'core.workspace.externalProjectLedger.corrupt';
const C2 = 'core.workspace.externalProjectLedger.unavailable';
const C3 = 'core.workspace.externalProjectLedger.outcomeUnknown';
const C4 = 'core.workspace.externalProjectLedger.staleCursor';
const C5 = CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_FULL_CODE;

export const CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.workspace.externalProjectLedger.read': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      params: z.strictObject({
        cursor: Cursor.optional(),
        maxImports: z.number().int().min(1).max(5_000).optional(),
        maxSessions: z.number().int().min(1).max(10_000).optional(),
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: ReadRes,
      error: inherentOperationErrorSchema([C1, C2, C4]),
    }),
  });

export const CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.externalProjectLedger.import': defineCanopyInstruction({
      ...BASE,
      idempotency: 'none',
      params: z.strictObject({
        action: ImportAction,
        _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
      }),
      result: ImportResult,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum([C1, C2, C3, C5]).optional(),
      }),
    }),
    'core.workspace.externalProjectLedger.mutate': defineCanopyInstruction({
      ...BASE,
      idempotency: 'none',
      params: z.strictObject({
        action: Action,
        _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
      }),
      result: MutRes,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum([C1, C2, C3, C5]).optional(),
      }),
    }),
  });
