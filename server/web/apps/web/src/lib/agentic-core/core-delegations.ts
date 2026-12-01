// ---------------------------------------------------------------------------
// Core's managed delegation API (agentic-core CAN-6293; cloud delegation
// contract 04, section 4): the request bodies Canopy web sends and the
// responses it reads. Every route sits under the caller's own session,
// `context-accounts/:accountId/agent-sessions/:agentSessionId/delegations`.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import type { SessionCapabilityBundle } from './types';

/** `POST .../delegations` (4.1), without `clientKey`, which the saga owns. */
export interface CoreDelegationCreateRequest {
  /** The parent's RUNNING turn. */
  readonly parentTurnId: string;
  /** The agent-actions idempotency key of the parent's call, ≤ 512 chars. */
  readonly callKey: string;
  readonly description: string;
  readonly name?: string;
  readonly prompt: string;
  readonly modelDefinitionId: string;
  readonly thinkingEffort?: string;
  readonly fastMode?: boolean;
  readonly writeGrant: 'read_only' | 'full';
  /**
   * The child's capability bundle, in the envelope every Core session body
   * takes (`digest` and `payload`). Core gives a child only this bundle.
   */
  readonly capabilityBundle?: SessionCapabilityBundle;
  readonly limits?: {
    readonly maxConcurrent?: number;
    readonly maxDepth?: number;
  };
  readonly ifBusy?: 'queue' | 'reject';
  readonly noticeBrand: {
    readonly displayName: string;
    readonly toolNamespace: string;
  };
}

const delegationStateSchema = z.enum(['held', 'active', 'closed']);

export type CoreDelegationState = z.infer<typeof delegationStateSchema>;

const snapshotSchema = z.object({
  delegationId: z.string(),
  clientKey: z.string(),
  agentSessionId: z.string(),
  parentDelegationId: z.string().nullable(),
  depth: z.number(),
  state: delegationStateSchema,
  phase: z.enum(['queued', 'starting', 'running', 'idle']),
  waitingFor: z.enum(['tree_limit', 'vm_slot']).nullable(),
  runGeneration: z.number(),
  resultIndex: z.number().nullable(),
  status: z.enum([
    'pending',
    'running',
    'waiting',
    'completed',
    'failed',
    'cancelled',
    'interrupted',
  ]),
  approvalPending: z.boolean(),
  route: z.object({
    modelDefinitionId: z.string().nullable(),
    harness: z.string().nullable(),
    thinkingEffort: z.string().nullable(),
    fastMode: z.boolean(),
    // The model the child's session runs on (CAN-6787); `gatewayId` is the
    // id the provider is called with. Nullish so an older Core still parses.
    runtimeModel: z
      .object({
        modelDefinitionId: z.string().nullable(),
        gatewayId: z.string(),
        name: z.string().nullable(),
      })
      .nullish(),
  }),
  writeGrant: z.enum(['read_only', 'full']),
  nestedAllowed: z.boolean(),
  name: z.string().nullable(),
  description: z.string(),
  // Token counts are null until a child message reports them (CAN-6787).
  usage: z.object({
    costUsd: z.string().nullable(),
    inputTokens: z.number().nullish(),
    outputTokens: z.number().nullish(),
    totalTokens: z.number().nullish(),
  }),
  stopReason: z.string().nullable(),
  createdAt: z.string(),
  activatedAt: z.string().nullable(),
  closedAt: z.string().nullable(),
});

/** A delegation as every Core route that returns one returns it (4.13). */
export type CoreDelegationSnapshot = z.infer<typeof snapshotSchema>;

const lookupSchema = z.discriminatedUnion('exists', [
  z.object({ exists: z.literal(false) }),
  z.object({
    exists: z.literal(true),
    delegationId: z.string(),
    agentSessionId: z.string(),
    state: delegationStateSchema,
    activatedAt: z.string().nullable(),
  }),
]);

/** `GET .../delegations/lookup?clientKey=` (4.2); it never creates anything. */
export type CoreDelegationLookup = z.infer<typeof lookupSchema>;

const closeSchema = z.object({
  delegationId: z.string().nullable(),
  state: z.literal('closed'),
});

/** `POST .../delegations/close` (4.4). */
export type CoreDelegationClose = z.infer<typeof closeSchema>;

type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issue: string };

function parsed<T>(result: z.ZodSafeParseResult<T>): Parsed<T> {
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, issue: result.error.message };
}

export function parseCoreDelegationSnapshot(
  value: unknown,
): Parsed<CoreDelegationSnapshot> {
  return parsed(snapshotSchema.safeParse(value));
}

export function parseCoreDelegationLookup(
  value: unknown,
): Parsed<CoreDelegationLookup> {
  return parsed(lookupSchema.safeParse(value));
}

export function parseCoreDelegationClose(
  value: unknown,
): Parsed<CoreDelegationClose> {
  return parsed(closeSchema.safeParse(value));
}

const listSchema = z.object({
  items: z.array(snapshotSchema),
  nextCursor: z.string().nullable(),
});

/** `GET .../delegations` (4.6): the caller's subtree, newest first. */
export type CoreDelegationList = z.infer<typeof listSchema>;

export interface CoreDelegationListQuery {
  /** Only this delegation's descendants. */
  readonly underDelegationId?: string;
  readonly includeClosed?: boolean;
  readonly cursor?: string;
  /** 1 to 100; Core's default is 100. */
  readonly limit?: number;
}

/** `POST .../messages` and `.../steer` (4.7, 4.8). */
export interface CoreDelegationMessageRequest {
  /** One run per id: a retry returns the run it already accepted. */
  readonly clientRequestId: string;
  readonly message: string;
  readonly ifBusy?: 'queue' | 'reject';
  readonly sender:
    | { readonly kind: 'agent' }
    | { readonly kind: 'user'; readonly userExternalId: string };
}

const messageReceiptSchema = z.object({
  delegationId: z.string(),
  runGeneration: z.number(),
  phase: snapshotSchema.shape.phase,
  replayed: z.boolean(),
});

/** The run a follow-up or steer started or reached. */
export type CoreDelegationMessageReceipt = z.infer<typeof messageReceiptSchema>;

const stopSchema = z.object({ accepted: z.literal(true) });

/** `POST .../stop` (4.9): recorded, not proof the child has stopped. */
export type CoreDelegationStop = z.infer<typeof stopSchema>;

const currentRunSchema = z
  .object({
    runGeneration: z.number(),
    phase: z.enum(['queued', 'running']),
  })
  .nullable();

const resultPageSchema = z.object({
  resultIndex: z.number(),
  runGeneration: z.number(),
  status: z.string(),
  errorCode: z.string().nullable(),
  exitReason: z.string().nullable(),
  settledAt: z.string(),
  text: z.string(),
  offset: z.number(),
  nextOffset: z.number().nullable(),
  totalBytes: z.number(),
  truncated: z.boolean(),
  current: currentRunSchema,
});

/** `GET .../results` (4.11): one UTF-8 byte page of a settled result. */
export type CoreDelegationResultPage = z.infer<typeof resultPageSchema>;

export interface CoreDelegationResultQuery {
  readonly resultIndex?: number;
  readonly offset?: number;
  readonly limit?: number;
}

const steeringSchema = z.object({
  requestId: z.string().min(1),
  replayed: z.boolean(),
});

/** `POST .../delegations/steering-requests` (4.12), called as the child. */
export type CoreDelegationSteeringReceipt = z.infer<typeof steeringSchema>;

export function parseCoreDelegationList(
  value: unknown,
): Parsed<CoreDelegationList> {
  return parsed(listSchema.safeParse(value));
}

export function parseCoreDelegationMessageReceipt(
  value: unknown,
): Parsed<CoreDelegationMessageReceipt> {
  return parsed(messageReceiptSchema.safeParse(value));
}

export function parseCoreDelegationStop(
  value: unknown,
): Parsed<CoreDelegationStop> {
  return parsed(stopSchema.safeParse(value));
}

export function parseCoreDelegationResultPage(
  value: unknown,
): Parsed<CoreDelegationResultPage> {
  return parsed(resultPageSchema.safeParse(value));
}

export function parseCoreDelegationSteeringReceipt(
  value: unknown,
): Parsed<CoreDelegationSteeringReceipt> {
  return parsed(steeringSchema.safeParse(value));
}

/**
 * The run Core reported with a `DELEGATION_RESULT_NOT_FOUND` answer, in its
 * error metadata: the latest run while it has no settled result yet.
 */
export function coreDelegationCurrentRunOf(
  metadata: unknown,
): z.infer<typeof currentRunSchema> | undefined {
  const parsedMetadata = z
    .object({ current: currentRunSchema })
    .safeParse(metadata);
  return parsedMetadata.success ? parsedMetadata.data.current : undefined;
}
