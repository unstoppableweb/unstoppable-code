import { z } from 'zod';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { CoreApprovalRuleTargetSchema } from './operations';

/**
 * Pending approval broker (CAN-6995 S4, CAN-9909). The core holds every open
 * tool-approval request and settles it from exactly one answer; it never
 * evaluates policy and never allows on its own.
 *
 * Contract for a host (the caller holding `host`):
 * - `open` with `wait` delivery (the default) blocks until the request
 *   settles and returns the settlement; abort the call (or `cancel`) to
 *   withdraw it. With `events` delivery it returns `open` at once, and the
 *   settlement arrives as a `settled` item on the `events` stream, so a host
 *   with many waiting requests holds one subscription per worktree and no
 *   call per request; `cancel` withdraws it, and the core cancels it once no
 *   subscription covers its chat.
 * - The host owns policy. When its rules change it calls `revise`, passing a
 *   verdict for each request it opened (`verdicts`). The core bumps its policy
 *   revision, refuses any allow from a card shown under an older revision and
 *   settles a `deny` verdict as `policy_denied` and a `failed` verdict as
 *   `revalidation_failed`. A request with no verdict is re-delivered as
 *   `prompt`.
 * - `hostRelease` settles from the host itself (mode widening). Passing the
 *   host's `authorityRevision` fences it: the core refuses a release older
 *   than the newest revision `revise` reported.
 *
 * Contract for a client (the caller holding `respond`): answer with the
 * `policyRevision` of the delivered card; an allow from an older card is
 * refused. A secret-input card is allowed only through `secretInput`.
 *
 * OS prompts and window ownership stay with the host: the core never decides
 * which window may answer.
 */
export const CORE_APPROVAL_PENDING_GRANTS = {
  read: 'core.approval.pending.read',
  respond: 'core.approval.pending.respond',
  host: 'core.approval.pending.host',
} as const;

const id = z.string().min(1).max(512);
const ErrorSchema = CanopyErrorPayloadSchema.omit({ code: true });
const StreamErrorSchema = ErrorSchema.extend({
  retry: CanopyQueryRetryDirectiveSchema,
});
const ApprovalScopeSchema = z.enum(['once', 'session', 'project', 'global']);
const PolicyRevisionSchema = z.number().int().nonnegative();
const AuthorityRevisionSchema = z.number().int().nonnegative();

/** A host's policy verdict for one open request at a new revision. */
export const CoreApprovalPendingVerdictSchema = z.strictObject({
  requestId: id,
  result: z.enum(['allow', 'deny', 'prompt', 'failed']),
});
export type CoreApprovalPendingVerdict = z.output<
  typeof CoreApprovalPendingVerdictSchema
>;
/** Verdicts one `revise` call may carry. */
export const CORE_APPROVAL_PENDING_MAX_VERDICTS = 1024;

/** Most characters an answer's deny reason carries across the boundary. */
export const CORE_APPROVAL_PENDING_MESSAGE_MAX = 4096;

/** The in-flight decision as it crosses the pending protocol boundary. */
const ApprovalDecisionParamsSchema = z.strictObject({
  behavior: z.enum(['allow', 'deny']),
  scope: ApprovalScopeSchema,
  target: CoreApprovalRuleTargetSchema.optional(),
  message: z.string().max(CORE_APPROVAL_PENDING_MESSAGE_MAX).optional(),
  stopTurn: z.boolean().optional(),
});
export type ApprovalDecisionParams = z.output<
  typeof ApprovalDecisionParamsSchema
>;
/** Alias for ApprovalDecisionParams as it crosses the pending protocol boundary. */
export type CoreApprovalPendingDecision = ApprovalDecisionParams;

/** Most characters a pending approval card's title or description carries. */
export const CORE_APPROVAL_PENDING_TEXT_MAX = 4096;

const PENDING_DETAILS_LIST_MAX = 4096;
const pendingDetailText = z.string().max(8 * 1024 * 1024);
const pendingReason = { reason: pendingDetailText.optional() };
const pendingOrigins = {
  origin: pendingDetailText,
  topOrigin: pendingDetailText.optional(),
};
const pendingFileChange = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('edit'),
    oldText: pendingDetailText,
    newText: pendingDetailText,
    replaceAll: z.boolean().optional(),
    truncated: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('write'),
    content: pendingDetailText,
    truncated: z.boolean().optional(),
  }),
]);

/**
 * Portable card details across the pending approval protocol boundary: omits
 * host filesystem paths (`cwd`, `path`) so the DTO stays host-path-free.
 */
const CoreApprovalPendingDetailsSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('command'),
    command: pendingDetailText,
    ...pendingReason,
  }),
  z.strictObject({
    kind: z.literal('file-write'),
    displayPath: pendingDetailText.optional(),
    change: pendingFileChange.optional(),
    itemId: pendingDetailText.optional(),
    ...pendingReason,
  }),
  z.strictObject({
    kind: z.literal('mcp'),
    server: pendingDetailText,
    tool: pendingDetailText,
    paramsDisplay: pendingDetailText.optional(),
    connector: pendingDetailText.optional(),
    account: pendingDetailText.optional(),
    ...pendingReason,
  }),
  z.strictObject({
    kind: z.literal('network'),
    host: pendingDetailText,
    ...pendingReason,
  }),
  z.strictObject({
    kind: z.literal('tool'),
    toolName: pendingDetailText,
    displayPath: pendingDetailText.optional(),
    inputSummary: pendingDetailText.optional(),
    presentation: z.literal('app-action').optional(),
    facts: z
      .array(
        z.strictObject({ label: pendingDetailText, value: pendingDetailText }),
      )
      .max(10)
      .optional(),
    ...pendingReason,
  }),
  z.strictObject({
    kind: z.literal('browser-upload'),
    ...pendingOrigins,
    files: z
      .array(
        z.strictObject({
          displayPath: pendingDetailText,
          sizeBytes: z.number().int().min(0),
        }),
      )
      .max(PENDING_DETAILS_LIST_MAX),
    ...pendingReason,
  }),
  z.strictObject({
    kind: z.literal('browser-file-request'),
    ...pendingOrigins,
    purpose: pendingDetailText.optional(),
    multiple: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('agent-secret-use'),
    tool: z.enum(['RunWithSecrets', 'WriteSecretsFile']),
    command: pendingDetailText.optional(),
    secretNames: z.array(pendingDetailText).max(PENDING_DETAILS_LIST_MAX),
  }),
]);

export const CoreApprovalPendingPresentationSchema = z.strictObject({
  surface: z.enum(['chat', 'non-chat']).optional(),
  provider: z.string().min(1).max(256),
  title: z.string().max(CORE_APPROVAL_PENDING_TEXT_MAX),
  description: z.string().max(CORE_APPROVAL_PENDING_TEXT_MAX).optional(),
  details: CoreApprovalPendingDetailsSchema,
  suggestedTarget: CoreApprovalRuleTargetSchema.optional(),
  secretInput: z
    .strictObject({
      kind: z.literal('secret-input'),
      bindingId: id,
      label: z.literal('API key'),
    })
    .optional(),
  toolUseId: id.optional(),
  subagentId: id.optional(),
  timerPauseOwnerId: id.optional(),
  projectId: id,
  worktreeId: id,
  chatId: id,
});
export type CoreApprovalPendingPresentation = z.output<
  typeof CoreApprovalPendingPresentationSchema
>;

const settlementVariants = [
  z.strictObject({
    state: z.literal('allowed'),
    decision: ApprovalDecisionParamsSchema,
    by: z.enum(['client', 'host']),
    secret: z.string().nullable(),
  }),
  z.strictObject({
    state: z.literal('denied'),
    decision: ApprovalDecisionParamsSchema.optional(),
    by: z.enum(['client', 'host', 'policy']),
    reason: z.enum(['policy_denied', 'revalidation_failed']).optional(),
  }),
  z.strictObject({ state: z.literal('cancelled'), reason: z.string() }),
  z.strictObject({ state: z.literal('expired') }),
  z.strictObject({ state: z.literal('failed'), reason: z.string() }),
] as const;

/** How a pending request ended — mirrors ApprovalSettlement. */
export const CoreApprovalPendingSettlementSchema = z.discriminatedUnion(
  'state',
  [...settlementVariants],
);
export type CoreApprovalPendingSettlement = z.output<
  typeof CoreApprovalPendingSettlementSchema
>;

/**
 * The result of core.approval.pending.open: the settlement for `wait`
 * delivery, or `open` for `events` delivery, whose settlement arrives as a
 * `settled` item on core.approval.pending.events.
 */
export const CoreApprovalPendingOpenResultSchema = z.discriminatedUnion(
  'state',
  [...settlementVariants, z.strictObject({ state: z.literal('open') })],
);
export type CoreApprovalPendingOpenResult = z.output<
  typeof CoreApprovalPendingOpenResultSchema
>;

export const CoreApprovalPendingEventItemSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('deliver'),
    requestId: id,
    policyRevision: PolicyRevisionSchema,
    presentation: CoreApprovalPendingPresentationSchema,
  }),
  z.strictObject({ kind: z.literal('withdraw'), requestId: id }),
  /** An `events`-delivery request ended; never sent for `wait` delivery. */
  z.strictObject({
    kind: z.literal('settled'),
    requestId: id,
    settlement: CoreApprovalPendingSettlementSchema,
  }),
]);
export type CoreApprovalPendingEventItem = z.output<
  typeof CoreApprovalPendingEventItemSchema
>;

export const CORE_APPROVAL_PENDING_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.approval.pending.list': defineCanopyQuery({
      plane: 'core',
      domain: 'approval',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.approval.pending.read'],
      params: z.strictObject({
        projectId: id,
        worktreeId: id,
        chatId: id.nullable(),
      }),
      result: z.strictObject({
        pending: z.array(
          z.strictObject({
            requestId: id,
            policyRevision: PolicyRevisionSchema,
            presentation: CoreApprovalPendingPresentationSchema,
          }),
        ),
      }),
      error: ErrorSchema.extend({ retry: CanopyQueryRetryDirectiveSchema }),
    }),
  });

export const CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.approval.pending.open': defineCanopyInstruction({
      plane: 'core',
      domain: 'approval',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: ['core.approval.pending.host'],
      params: z.strictObject({
        requestId: id,
        presentation: CoreApprovalPendingPresentationSchema,
        sessionKey: id,
        timeoutMs: z.number().int().nonnegative().nullable(),
        /**
         * `wait` (default) holds the call until the request settles.
         * `events` returns `open` at once and reports the settlement as a
         * `settled` events item, so a host holds no call per waiting
         * request; the core cancels such a request (`host_disconnected`)
         * once no events subscription covers its chat.
         */
        delivery: z.enum(['wait', 'events']).optional(),
      }),
      result: CoreApprovalPendingOpenResultSchema,
      error: ErrorSchema.extend({ retry: CanopyQueryRetryDirectiveSchema }),
    }),
    'core.approval.pending.cancel': defineCanopyInstruction({
      plane: 'core',
      domain: 'approval',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: ['core.approval.pending.host'],
      params: z.strictObject({
        requestId: id,
        reason: z.string().max(256),
      }),
      result: z.strictObject({ cancelled: z.boolean() }),
      error: ErrorSchema.extend({ retry: CanopyQueryRetryDirectiveSchema }),
    }),
    'core.approval.pending.revise': defineCanopyInstruction({
      plane: 'core',
      domain: 'approval',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: ['core.approval.pending.host'],
      params: z.strictObject({
        /** The host's verdict for each request it opened, at the new revision. */
        verdicts: z
          .array(CoreApprovalPendingVerdictSchema)
          .max(CORE_APPROVAL_PENDING_MAX_VERDICTS)
          .optional(),
        /** The host's own authority revision; fences later `hostRelease` calls. */
        authorityRevision: AuthorityRevisionSchema.optional(),
      }),
      result: z.strictObject({}),
      error: ErrorSchema.extend({ retry: CanopyQueryRetryDirectiveSchema }),
    }),
    'core.approval.pending.hostRelease': defineCanopyInstruction({
      plane: 'core',
      domain: 'approval',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: ['core.approval.pending.host'],
      params: z.strictObject({
        requestId: id,
        sessionKey: id,
        decision: ApprovalDecisionParamsSchema,
        /**
         * The host authority revision the release was decided under. The core
         * refuses it when `revise` already reported a newer one.
         */
        authorityRevision: AuthorityRevisionSchema.optional(),
      }),
      result: z.strictObject({ settled: z.boolean() }),
      error: ErrorSchema.extend({ retry: CanopyQueryRetryDirectiveSchema }),
    }),
    'core.approval.pending.respond': defineCanopyInstruction({
      plane: 'core',
      domain: 'approval',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.approval.pending.respond'],
      params: z.strictObject({
        requestId: id,
        projectId: id,
        worktreeId: id,
        chatId: id,
        decision: ApprovalDecisionParamsSchema,
        policyRevision: PolicyRevisionSchema.nullable(),
        _meta: CanopyRequestMetadataSchema.extend({
          idempotencyKey: z.string().min(1).max(512),
        }),
      }),
      result: z.strictObject({ settled: z.boolean() }),
      error: ErrorSchema.extend({ retry: CanopyKeyedRetryDirectiveSchema }),
    }),
    'core.approval.pending.dismiss': defineCanopyInstruction({
      plane: 'core',
      domain: 'approval',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: ['core.approval.pending.respond'],
      params: z.strictObject({
        requestId: id,
        projectId: id,
        worktreeId: id,
        chatId: id,
      }),
      result: z.strictObject({ settled: z.boolean() }),
      error: ErrorSchema.extend({ retry: CanopyQueryRetryDirectiveSchema }),
    }),
    'core.approval.pending.secretInput': defineCanopyInstruction({
      plane: 'core',
      domain: 'approval',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: ['core.approval.pending.respond'],
      params: z.strictObject({
        requestId: id,
        bindingId: id,
        projectId: id,
        worktreeId: id,
        chatId: id,
        secret: z.string().trim().max(16384),
        /** The delivered card's revision; a missing or older one is refused. */
        policyRevision: PolicyRevisionSchema.nullable().optional(),
      }),
      result: z.strictObject({ settled: z.boolean() }),
      error: ErrorSchema.extend({ retry: CanopyQueryRetryDirectiveSchema }),
    }),
  });

export const CORE_APPROVAL_PENDING_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.approval.pending.events': defineCanopyStream({
      plane: 'core',
      domain: 'approval',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.approval.pending.read'],
      params: z.strictObject({
        projectId: id,
        worktreeId: id,
        chatId: id.nullable(),
        cursor: CanopyStreamCursorSchema.nullable(),
      }),
      openResult: z.strictObject({
        subscriptionId: id,
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: CoreApprovalPendingEventItemSchema,
      end: CanopyStreamEndSchema.extend({
        error: StreamErrorSchema.nullable(),
      }),
      error: StreamErrorSchema,
    }),
  });
