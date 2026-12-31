import { z } from 'zod';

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
import { inherentOperationErrorSchema } from '../shared';

export const CORE_PULL_REQUEST_WATCH_LEDGER_GRANTS = {
  host: 'core.pullRequest.watchLedger.host',
} as const;

const ID = z.string().min(1).max(512);
const TIMESTAMP = z.string().min(1).max(64);
const EPOCH_MS = z.number().int().nonnegative().max(8.64e15);

const TargetFields = {
  projectId: ID,
  worktreeId: ID,
  createdAt: z.string().min(1).max(128).optional(),
};

export const CorePullRequestWatchLedgerEntrySchema = z.strictObject({
  createdAt: z.string().min(1).max(128).optional(),
  lastAttemptAt: TIMESTAMP.optional(),
  lastSuccessAt: TIMESTAMP.optional(),
  dataUpdatedAt: TIMESTAMP.optional(),
  nextDueAt: TIMESTAMP.optional(),
  lastFailureAt: TIMESTAMP.optional(),
  retryAfterAt: TIMESTAMP.optional(),
  consecutiveFailures: z.number().int().nonnegative().max(1_000_000),
});
export type CorePullRequestWatchLedgerEntry = z.output<
  typeof CorePullRequestWatchLedgerEntrySchema
>;

export const CorePullRequestWatchLedgerReadParamsSchema = z.strictObject({
  ...TargetFields,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CorePullRequestWatchLedgerReadResultSchema = z.strictObject({
  entry: CorePullRequestWatchLedgerEntrySchema.nullable(),
});

export const CorePullRequestWatchLedgerOutcomeSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({ kind: z.literal('attempt'), at: EPOCH_MS }),
    z.strictObject({
      kind: z.literal('success'),
      at: EPOCH_MS,
      dataChanged: z.boolean(),
      nextDueAt: EPOCH_MS,
    }),
    z.strictObject({ kind: z.literal('failure'), at: EPOCH_MS }),
  ],
);
export type CorePullRequestWatchLedgerOutcome = z.output<
  typeof CorePullRequestWatchLedgerOutcomeSchema
>;

export const CorePullRequestWatchLedgerRecordParamsSchema = z.strictObject({
  ...TargetFields,
  outcome: CorePullRequestWatchLedgerOutcomeSchema,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});

export const CorePullRequestWatchLedgerRecordResultSchema = z.strictObject({
  entry: CorePullRequestWatchLedgerEntrySchema,
});

export const CorePullRequestWatchLedgerRemoveParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});

export const CorePullRequestWatchLedgerRemoveResultSchema = z.strictObject({
  removed: z.boolean(),
});

const WATCH_LEDGER_ERROR_SCHEMA = inherentOperationErrorSchema([
  'core.pullRequest.watchLedger.unavailable',
]);

export const CORE_PULL_REQUEST_WATCH_LEDGER_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.pullRequest.watchLedger.read': defineCanopyQuery({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_PULL_REQUEST_WATCH_LEDGER_GRANTS.host],
      params: CorePullRequestWatchLedgerReadParamsSchema,
      result: CorePullRequestWatchLedgerReadResultSchema,
      error: WATCH_LEDGER_ERROR_SCHEMA,
    }),
  });

export const CORE_PULL_REQUEST_WATCH_LEDGER_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pullRequest.watchLedger.record': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_PULL_REQUEST_WATCH_LEDGER_GRANTS.host],
      params: CorePullRequestWatchLedgerRecordParamsSchema,
      result: CorePullRequestWatchLedgerRecordResultSchema,
      error: WATCH_LEDGER_ERROR_SCHEMA,
    }),
    'core.pullRequest.watchLedger.remove': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_PULL_REQUEST_WATCH_LEDGER_GRANTS.host],
      params: CorePullRequestWatchLedgerRemoveParamsSchema,
      result: CorePullRequestWatchLedgerRemoveResultSchema,
      error: WATCH_LEDGER_ERROR_SCHEMA,
    }),
  });
