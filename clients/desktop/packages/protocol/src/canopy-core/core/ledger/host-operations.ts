import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { LedgerQueryErrorSchema } from './operations';
import { LedgerContainerSchema, LedgerUuidSchema } from './schemas';

/*
 * The Agent Ledger host channel (CAN-9905 LG-3a, Ruling 16:18 UK Dec 14).
 * core-daemon runs the Ledger service and answers the `core.ledger.*`
 * operations. What only Electron main holds it reads back over
 * `core.ledger.hostRequests` (main answers on `core.ledger.hostRequest.respond`):
 * live chats and delegates, delegate lineage and where a source opens. Main
 * pushes its paused pipeline agents with `core.ledger.pipelineAgents.replace`,
 * and follows committed changes and new pending titles on
 * `core.ledger.changes`.
 *
 * Every operation here needs `core.ledger.host`, which the daemon grants only
 * to the launching desktop's proven peer: never to a window, the renderer
 * relay or Remote Control. A host request and its answer carry IDs,
 * timestamps, counts and display names, never entry text.
 */

export const LEDGER_HOST_GRANT = 'core.ledger.host' as const;

/** A host request's arguments or answer, JSON-encoded, at most this long. */
export const LEDGER_HOST_PAYLOAD_MAX_BYTES = 256 * 1024;

/** What the daemon's Ledger reads back from main, by engine port. */
export const LEDGER_HOST_PORTS = [
  'liveChats',
  'liveDelegates',
  'delegateLineage',
  'newDelegates',
  'sourceAvailability',
  // LG-3b1: the lifecycle's container reads (Q3, until L6 moves those
  // stores), session-end facts and the two phases of an admission lease
  // (gap fix 2).
  'chatTabs',
  'worktreeCreatedAt',
  'workEntries',
  'lifecyclePersistence',
  'delegateGeneration',
  'chatArchived',
  'admissionAcquire',
  'admissionRelease',
  // LG-3b2: sync's workspace ownership and mirror capability reads, and the
  // Feed's project and task display names (LG-4; names only, never text).
  'workspaceOwner',
  'globalScopes',
  'workNames',
] as const;
export const LedgerHostPortSchema = z.enum(LEDGER_HOST_PORTS);
export type LedgerHostPort = z.output<typeof LedgerHostPortSchema>;

const PayloadJsonSchema = z.string().max(LEDGER_HOST_PAYLOAD_MAX_BYTES);
const LedgerInstantSchema = z.string().min(1).max(64);
const LedgerHostIdSchema = z.string().min(1).max(256);

export const LedgerHostRequestSchema = z.strictObject({
  requestId: LedgerUuidSchema,
  port: LedgerHostPortSchema,
  argsJson: PayloadJsonSchema,
});
export type LedgerHostRequest = z.output<typeof LedgerHostRequestSchema>;

export const LedgerHostResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), valueJson: PayloadJsonSchema }),
  z.strictObject({ ok: z.literal(false), reason: z.enum(['failed']) }),
]);
export type LedgerHostResponse = z.output<typeof LedgerHostResponseSchema>;

/** A paused pipeline agent main offers as an owner (gap fix 1). */
export const LedgerHostPausedAgentSchema = z.strictObject({
  agentSessionId: LedgerHostIdSchema,
  displayName: z.string().max(512),
  executionId: LedgerHostIdSchema,
  jobId: LedgerHostIdSchema,
  stepId: LedgerHostIdSchema,
  attempt: z.number().int().nonnegative(),
  container: LedgerContainerSchema,
  containerCreatedAt: LedgerInstantSchema.optional(),
  checkpointId: LedgerHostIdSchema,
  executionGeneration: z.number().int().nonnegative(),
  pausedAt: LedgerInstantSchema.nullable(),
});

/** A committed change or a new pending title, ids only. */
export const LedgerHostChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('entry'),
    container: LedgerContainerSchema,
    ledgerId: LedgerUuidSchema,
    entryId: LedgerUuidSchema,
    revision: z.number().int().nonnegative(),
    titleResolved: z.literal(true).optional(),
  }),
  z.strictObject({
    kind: z.literal('pendingTitle'),
    ledgerId: LedgerUuidSchema,
    entryId: LedgerUuidSchema,
    createdAt: LedgerInstantSchema,
    attempts: z.number().int().nonnegative(),
    lastAttemptAt: LedgerInstantSchema.nullable(),
  }),
  // LG-3b2: how entries sync changed (never content), or the mirror refused
  // summaries and main reads its organizations' enforced settings again.
  z.strictObject({
    kind: z.literal('sync'),
    change: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('scope'),
        container: LedgerContainerSchema,
        ledgerId: LedgerUuidSchema,
      }),
      z.strictObject({ kind: z.enum(['all', 'accounts_rebound']) }),
    ]),
  }),
  z.strictObject({ kind: z.literal('syncProhibited') }),
]);
export type LedgerHostChange = z.output<typeof LedgerHostChangeSchema>;

const StreamParamsSchema = z.strictObject({
  cursor: z.null().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
const StreamOpenSchema = z.strictObject({
  subscriptionId: LedgerHostIdSchema,
  acceptedCursor: z.null(),
});
const StreamEndSchema = CanopyStreamEndSchema.extend({
  error: LedgerQueryErrorSchema.nullable(),
});

export const LEDGER_HOST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.ledger.hostRequest.respond': defineCanopyInstruction({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      // A repeat answers `already_settled`.
      idempotency: 'inherent',
      params: z.strictObject({
        requestId: LedgerUuidSchema,
        response: LedgerHostResponseSchema,
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({
        outcome: z.enum(['applied', 'already_settled']),
      }),
    }),
    'core.ledger.pipelineAgents.replace': defineCanopyInstruction({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      // A lower or equal generation is dropped, so a repeat is a no-op.
      idempotency: 'inherent',
      params: z.strictObject({
        generation: z.number().int().nonnegative(),
        agents: z.array(LedgerHostPausedAgentSchema).max(10_000),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ applied: z.boolean() }),
    }),
  });

export const LEDGER_HOST_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    // One owner subscription at a time: a new one replaces the old and
    // receives every pending request again.
    'core.ledger.hostRequests': defineCanopyStream({
      plane: 'core',
      domain: 'ledger',
      // 2: the lifecycle, sweep, lease and TRANSITIONAL S1 sync ports
      // (CAN-9905 LG-3b1).
      // 3: LG-3b2 sync and Feed ports; S1 and the sync-status ports gone.
      version: 3,
      placement: 'core-only',
      requiredGrants: ['core.ledger.host'],
      idempotency: 'inherent',
      params: StreamParamsSchema,
      openResult: StreamOpenSchema,
      item: LedgerHostRequestSchema,
      end: StreamEndSchema,
      error: LedgerQueryErrorSchema,
    }),
    // Live only, from the time the stream opened.
    'core.ledger.changes': defineCanopyStream({
      plane: 'core',
      domain: 'ledger',
      // 2: the TRANSITIONAL S2 `scopeForgotten` item (CAN-9905 LG-3b1).
      // 3: LG-3b2 sync and syncProhibited items; S2 gone.
      version: 3,
      placement: 'core-only',
      requiredGrants: ['core.ledger.host'],
      idempotency: 'inherent',
      params: StreamParamsSchema,
      openResult: StreamOpenSchema,
      item: LedgerHostChangeSchema,
      end: StreamEndSchema,
      error: LedgerQueryErrorSchema,
    }),
  },
);
