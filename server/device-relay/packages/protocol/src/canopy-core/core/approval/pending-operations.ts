import { z } from 'zod';
import { isSafePortableRelativePath } from '../../../safe-relative-path';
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

export const CORE_APPROVAL_PENDING_GRANTS = {
  read: 'core.approval.pending.read',
  respond: 'core.approval.pending.respond',
  host: 'core.approval.pending.host',
} as const;

export const CORE_APPROVAL_PENDING_OPEN_DESKTOP_ONLY_REVISION = 2;
export const CORE_APPROVAL_PENDING_LIST_EVERY_SCOPE_REVISION = 2;
export const CORE_APPROVAL_PENDING_SECRET_PLACE_REVISIONS = {
  open: 3,
  list: 3,
  events: 2,
} as const;

const id = z.string().min(1).max(512);
const ErrorSchema = CanopyErrorPayloadSchema.omit({ code: true });
const StreamErrorSchema = ErrorSchema.extend({
  retry: CanopyQueryRetryDirectiveSchema,
});
const ApprovalScopeSchema = z.enum(['once', 'session', 'project', 'global']);
const PolicyRevisionSchema = z.number().int().nonnegative();
const AuthorityRevisionSchema = z.number().int().nonnegative();

export const CoreApprovalPendingVerdictSchema = z.strictObject({
  requestId: id,
  result: z.enum(['allow', 'deny', 'prompt', 'failed']),
});
export type CoreApprovalPendingVerdict = z.output<
  typeof CoreApprovalPendingVerdictSchema
>;
export const CORE_APPROVAL_PENDING_MAX_VERDICTS = 1024;

export const CORE_APPROVAL_PENDING_MESSAGE_MAX = 4096;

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
export type CoreApprovalPendingDecision = ApprovalDecisionParams;

export const CORE_APPROVAL_PENDING_TEXT_MAX = 4096;

const PENDING_DETAILS_LIST_MAX = 4096;
const pendingDetailText = z.string().max(8 * 1024 * 1024);
const pendingInsidePath = z.string().refine(isSafePortableRelativePath);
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
    displayPath: pendingInsidePath.optional(),
    displayFolder: pendingInsidePath.optional(),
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

export function visiblePath(path: string): string {
  return path.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    character === '\n'
      ? '\\n'
      : `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`,
  );
}

type PendingSecretUse = Extract<
  CoreApprovalPendingPresentation['details'],
  { kind: 'agent-secret-use' }
>;

export function pendingSecretUseOf(use: {
  readonly tool: PendingSecretUse['tool'];
  readonly command?: string;
  readonly path?: string;
  readonly cwd?: string;
  readonly secretNames: readonly string[];
}): PendingSecretUse {
  return {
    kind: 'agent-secret-use',
    tool: use.tool,
    ...(use.command !== undefined && { command: use.command }),
    ...(isSafePortableRelativePath(use.path) && { displayPath: use.path }),
    ...(isSafePortableRelativePath(use.cwd) && { displayFolder: use.cwd }),
    secretNames: [...use.secretNames],
  };
}

export function withoutSecretPlace(
  presentation: CoreApprovalPendingPresentation,
): CoreApprovalPendingPresentation {
  const { details } = presentation;
  if (details.kind !== 'agent-secret-use') return presentation;
  const { tool, command, secretNames } = details;
  return {
    ...presentation,
    details: pendingSecretUseOf({
      tool,
      secretNames,
      ...(command !== undefined && { command }),
    }),
  };
}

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

export const CoreApprovalPendingSettlementSchema = z.discriminatedUnion(
  'state',
  [...settlementVariants],
);
export type CoreApprovalPendingSettlement = z.output<
  typeof CoreApprovalPendingSettlementSchema
>;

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
    denyOnly: z.literal(true).optional(),
  }),
  z.strictObject({ kind: z.literal('withdraw'), requestId: id }),
  z.strictObject({
    kind: z.literal('settled'),
    requestId: id,
    settlement: CoreApprovalPendingSettlementSchema,
  }),
]);
export type CoreApprovalPendingEventItem = z.output<
  typeof CoreApprovalPendingEventItemSchema
>;

const PendingListScopeSchema = z
  .strictObject({
    projectId: id.nullable(),
    worktreeId: id.nullable(),
    chatId: id.nullable(),
    forPairedDevice: z.boolean().optional(),
    secretPlaces: z.boolean().optional(),
  })
  .refine(
    ({ projectId, worktreeId, chatId }) =>
      projectId === null
        ? worktreeId === null && chatId === null
        : worktreeId !== null,
    { message: 'Name a project and its worktree, or neither.' },
  );

export const CORE_APPROVAL_PENDING_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.approval.pending.list': defineCanopyQuery({
      plane: 'core',
      domain: 'approval',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.approval.pending.read'],
      params: PendingListScopeSchema,
      result: z.strictObject({
        pending: z.array(
          z.strictObject({
            requestId: id,
            policyRevision: PolicyRevisionSchema,
            presentation: CoreApprovalPendingPresentationSchema,
            denyOnly: z.literal(true).optional(),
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
        delivery: z.enum(['wait', 'events']).optional(),
        desktopOnly: z.boolean().optional(),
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
        verdicts: z
          .array(CoreApprovalPendingVerdictSchema)
          .max(CORE_APPROVAL_PENDING_MAX_VERDICTS)
          .optional(),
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
        secretPlaces: z.boolean().optional(),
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
