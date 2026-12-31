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

export const LEDGER_HOST_GRANT = 'core.ledger.host' as const;

export const LEDGER_HOST_PAYLOAD_MAX_BYTES = 256 * 1024;

export const LEDGER_HOST_PORTS = [
  'liveChats',
  'liveDelegates',
  'delegateLineage',
  'newDelegates',
  'sourceAvailability',
  'chatTabs',
  'worktreeCreatedAt',
  'workEntries',
  'lifecyclePersistence',
  'delegateGeneration',
  'chatArchived',
  'admissionAcquire',
  'admissionRelease',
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
    'core.ledger.hostRequests': defineCanopyStream({
      plane: 'core',
      domain: 'ledger',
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
    'core.ledger.changes': defineCanopyStream({
      plane: 'core',
      domain: 'ledger',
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
