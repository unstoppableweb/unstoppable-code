import { z } from 'zod';
import type { SessionCapabilityBundle } from './types';

export interface CoreDelegationCreateRequest {
  readonly parentTurnId: string;
  readonly callKey: string;
  readonly description: string;
  readonly name?: string;
  readonly prompt: string;
  readonly modelDefinitionId: string;
  readonly thinkingEffort?: string;
  readonly fastMode?: boolean;
  readonly writeGrant: 'read_only' | 'full';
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

export type CoreDelegationLookup = z.infer<typeof lookupSchema>;

const closeSchema = z.object({
  delegationId: z.string().nullable(),
  state: z.literal('closed'),
});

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

export type CoreDelegationList = z.infer<typeof listSchema>;

export interface CoreDelegationListQuery {
  readonly underDelegationId?: string;
  readonly includeClosed?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface CoreDelegationMessageRequest {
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

export type CoreDelegationMessageReceipt = z.infer<typeof messageReceiptSchema>;

const stopSchema = z.object({ accepted: z.literal(true) });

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

export function coreDelegationCurrentRunOf(
  metadata: unknown,
): z.infer<typeof currentRunSchema> | undefined {
  const parsedMetadata = z
    .object({ current: currentRunSchema })
    .safeParse(metadata);
  return parsedMetadata.success ? parsedMetadata.data.current : undefined;
}
