import { z } from 'zod';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import { CanopyErrorKindSchema } from '../../errors';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { MAX_SHARED_ARTIFACT_TITLE_LENGTH } from '../../../shared-artifacts';
import {
  AnySharedArtifactSchema,
  LIVE_ARTIFACT_ERROR_CODES,
  LiveArtifactDeviceIdSchema,
  LiveArtifactPortSchema,
  LiveArtifactSchema,
  LiveArtifactWorkspaceSchema,
  SHARED_ARTIFACT_ERROR_CODES,
  SharedArtifactAudienceInputSchema,
  SharedArtifactRenameParamsSchema,
  SharedArtifactUnshareParamsSchema,
  SharedArtifactUnshareResultSchema,
} from '../sharedArtifact/operations';

export const LIVE_ARTIFACT_HOST_PEER_GRANT = 'core.liveArtifactHost.peer';

export const LIVE_ARTIFACT_HOST_ERROR_CODES = {
  notAttached: 'core.liveArtifactHost.notAttached',
  unavailable: 'core.liveArtifactHost.unavailable',
} as const;

export const LiveArtifactShareRefusalSchema = z.enum([
  'disabled',
  'tooMany',
  'notListening',
  'appListener',
  'notInWorkspace',
  'ownershipUnavailable',
  'portInUse',
  'sharedByPerson',
  'audienceRequired',
  'audienceUnavailable',
  'publicSharingDisabled',
  'publicationDisabled',
  'takenDown',
  'notFound',
  'unavailable',
]);
export type LiveArtifactShareRefusal = z.output<
  typeof LiveArtifactShareRefusalSchema
>;

export const LiveArtifactOfflineReasonSchema = z.enum([
  'notListening',
  'appListener',
  'notInWorkspace',
  'otherProgram',
  'ownershipUnavailable',
  'disabled',
  'unreachable',
  'replaced',
  'budgetExceeded',
]);

const mode = z.enum(['agent', 'person']);

export const LiveArtifactServingStatusSchema = z.strictObject({
  artifactId: z.uuid(),
  workspace: LiveArtifactWorkspaceSchema,
  port: LiveArtifactPortSchema,
  mode,
  connected: z.boolean(),
  lastConnectedAt: z.iso.datetime({ offset: true }).nullable(),
  offlineReason: LiveArtifactOfflineReasonSchema.nullable(),
});
export type LiveArtifactServingStatus = z.output<
  typeof LiveArtifactServingStatusSchema
>;

const MAX_WORKSPACE_ROOTS = 8;

export const LiveArtifactHostShareParamsSchema = z.strictObject({
  accountId: z.string().min(1).max(256),
  mode,
  workspace: LiveArtifactWorkspaceSchema,
  roots: z
    .array(z.string().min(1).max(4096))
    .max(MAX_WORKSPACE_ROOTS)
    .optional(),
  port: LiveArtifactPortSchema,
  title: z.string().min(1).max(MAX_SHARED_ARTIFACT_TITLE_LENGTH),
  audience: SharedArtifactAudienceInputSchema.optional(),
  public: z.boolean().optional(),
  artifactId: z.uuid().optional(),
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: z.string().min(1).max(480),
  }),
});
export type LiveArtifactHostShareParams = z.output<
  typeof LiveArtifactHostShareParamsSchema
>;

export const LiveArtifactShareOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.enum(['created', 'repointed', 'updated', 'unchanged']),
    artifact: LiveArtifactSchema,
    serving: LiveArtifactServingStatusSchema,
  }),
  z.strictObject({
    status: z.literal('refused'),
    reason: LiveArtifactShareRefusalSchema,
    artifact: LiveArtifactSchema.optional(),
  }),
]);
export type LiveArtifactShareOutcome = z.output<
  typeof LiveArtifactShareOutcomeSchema
>;

const hostedRefusal = z.strictObject({
  status: z.literal('refused'),
  kind: CanopyErrorKindSchema,
  code: z.enum(SHARED_ARTIFACT_ERROR_CODES).optional(),
  liveCode: z.enum(LIVE_ARTIFACT_ERROR_CODES).optional(),
});
export type LiveArtifactHostRefusal = z.output<typeof hostedRefusal>;

export const LiveArtifactHostRenameOutcomeSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('answered'),
      artifact: AnySharedArtifactSchema,
    }),
    hostedRefusal,
  ],
);
export type LiveArtifactHostRenameOutcome = z.output<
  typeof LiveArtifactHostRenameOutcomeSchema
>;

export const LiveArtifactHostUnshareOutcomeSchema = z.discriminatedUnion(
  'status',
  [
    SharedArtifactUnshareResultSchema.extend({ status: z.literal('answered') }),
    hostedRefusal,
  ],
);
export type LiveArtifactHostUnshareOutcome = z.output<
  typeof LiveArtifactHostUnshareOutcomeSchema
>;

const count = z.int().nonnegative();
const correlation = { requestId: count };

export const LIVE_ARTIFACT_HOST_METHODS = [
  'portReserved',
  'listeners',
  'relayDevice',
] as const;

export const LiveArtifactHostRequestSchema = z.discriminatedUnion('method', [
  z.strictObject({
    ...correlation,
    deadlineAtMs: count,
    method: z.literal('portReserved'),
    params: z.strictObject({ port: LiveArtifactPortSchema }),
  }),
  z.strictObject({
    ...correlation,
    deadlineAtMs: count,
    method: z.literal('listeners'),
    params: z.strictObject({ port: LiveArtifactPortSchema }),
  }),
  z.strictObject({
    ...correlation,
    deadlineAtMs: count,
    method: z.literal('relayDevice'),
    params: z.strictObject({}),
  }),
]);
export type LiveArtifactHostRequest = z.output<
  typeof LiveArtifactHostRequestSchema
>;

export const LiveArtifactHostReplySchema = z.union([
  z.strictObject({
    ...correlation,
    method: z.literal('portReserved'),
    ok: z.literal(true),
    result: z.strictObject({ reserved: z.boolean() }),
  }),
  z.strictObject({
    ...correlation,
    method: z.literal('listeners'),
    ok: z.literal(true),
    result: z.strictObject({
      reserved: z.boolean(),
      processIds: z.array(z.int().positive()).max(4096),
    }),
  }),
  z.strictObject({
    ...correlation,
    method: z.literal('relayDevice'),
    ok: z.literal(true),
    result: z.strictObject({ deviceId: LiveArtifactDeviceIdSchema }),
  }),
  z.strictObject({
    ...correlation,
    method: z.enum(LIVE_ARTIFACT_HOST_METHODS),
    ok: z.literal(false),
    reason: z.enum(['unavailable', 'expired']),
  }),
]);
export type LiveArtifactHostReply = z.output<
  typeof LiveArtifactHostReplySchema
>;

const BASE = {
  plane: 'core',
  domain: 'liveArtifactHost',
  version: 1,
  placement: 'core-only',
  requiredGrants: [LIVE_ARTIFACT_HOST_PEER_GRANT],
} as const;
const E = LIVE_ARTIFACT_HOST_ERROR_CODES;
const errors = inherentOperationErrorSchema([E.notAttached, E.unavailable]);

export const CORE_LIVE_ARTIFACT_HOST_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.liveArtifactHost.served.list': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      params: z.strictObject({
        accountId: z.string().min(1).max(256),
        workspace: LiveArtifactWorkspaceSchema,
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({
        artifacts: z.array(LiveArtifactServingStatusSchema).max(100),
      }),
      error: errors,
    }),
  });

export const CORE_LIVE_ARTIFACT_HOST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.liveArtifactHost.share': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      params: LiveArtifactHostShareParamsSchema,
      result: LiveArtifactShareOutcomeSchema,
      error: keyedOperationErrorSchema([E.notAttached, E.unavailable]),
    }),
    'core.liveArtifactHost.rename': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      params: SharedArtifactRenameParamsSchema.extend({
        accountId: z.string().min(1).max(256),
      }),
      result: LiveArtifactHostRenameOutcomeSchema,
      error: keyedOperationErrorSchema([E.notAttached, E.unavailable]),
    }),
    'core.liveArtifactHost.unshare': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      params: SharedArtifactUnshareParamsSchema.extend({
        accountId: z.string().min(1).max(256),
      }),
      result: LiveArtifactHostUnshareOutcomeSchema,
      error: keyedOperationErrorSchema([E.notAttached, E.unavailable]),
    }),
    'core.liveArtifactHost.wake': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      params: z.strictObject({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({}),
      error: errors,
    }),
    'core.liveArtifactHost.respond': defineCanopyInstruction({
      ...BASE,
      idempotency: 'none',
      params: z.strictObject({
        reply: LiveArtifactHostReplySchema,
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({}),
      error: errors,
    }),
  });

const streamError = z.strictObject({
  kind: CanopyErrorKindSchema,
  message: z.string(),
  code: z.enum([E.notAttached, E.unavailable]).optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});

export const CORE_LIVE_ARTIFACT_HOST_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.liveArtifactHost.requests': defineCanopyStream({
      ...BASE,
      idempotency: 'inherent',
      params: z.strictObject({
        cursor: z.null().optional(),
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: z.null(),
      }),
      item: LiveArtifactHostRequestSchema,
      end: CanopyStreamEndSchema.extend({ error: streamError.nullable() }),
      error: streamError,
    }),
  });
