import { z } from 'zod';

import { BOT_MODE_ORIGINS_MAX } from '../../../bots/bot-mode-origins';
import { BotIdSchema } from './record';
import { BOT_MODES } from '../../../bots/bot-mode';
import { canopyJsonValueSchemaWithin } from '../../errors';

/**
 * CAN-10157 (Bot modes S6a): the owner-only Bot approvals file. Each row is
 * a call the Bot-mode gate held for the person's answer, or the one-shot
 * grant an Approve made of it. Rows are validated when read: a row whose
 * state disagrees with its answer or claim never reads as a grant.
 */
export const BOT_APPROVALS_VERSION = 1;
export const BOT_APPROVAL_LIMITS = Object.freeze({
  openPerChat: 5,
  open: 50,
  callBytes: 16 * 1024,
  /** A request waits this long; a grant lives this long from its answer. */
  ttlMs: 24 * 60 * 60 * 1000,
  /** Closed rows are kept this long (7 days). */
  closedRetentionMs: 7 * 24 * 60 * 60 * 1000,
  /**
   * At most this many closed rows older than a day are kept, the newest by
   * closing time; the Bot mode nudge (CAN-10160) reads past them as cut.
   */
  closedKept: 200,
});

/** UTF-8 size of a stored call, as written to the file. */
export function botApprovalCallBytes(call: unknown): number {
  return new TextEncoder().encode(JSON.stringify(call) ?? '').length;
}

const IsoSchema = z.iso.datetime();
const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const IdSchema = z.string().min(1).max(256);
const ChatSchema = z.strictObject({
  projectId: IdSchema,
  worktreeId: IdSchema,
  chatId: IdSchema,
});
const ContextSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal') }),
  z.strictObject({ kind: z.literal('organization'), organizationId: IdSchema }),
]);

export const BotApprovalRequestSchema = z.strictObject({
  botId: IdSchema,
  chat: ChatSchema,
  surface: z.enum(['app-action', 'native']),
  toolKey: IdSchema,
  actionKey: IdSchema,
  actionClass: z.string().min(1).max(64),
  fingerprint: Sha256Schema,
  contextKey: Sha256Schema,
  context: ContextSchema,
  requestedMode: z.enum(BOT_MODES),
  call: canopyJsonValueSchemaWithin(BOT_APPROVAL_LIMITS.callBytes),
});
export type BotApprovalRequest = z.infer<typeof BotApprovalRequestSchema>;

const ApprovalIdSchema = z.string().regex(/^bot_approval_[0-9a-f-]{36}$/);

export const BotApprovalRowSchema = BotApprovalRequestSchema.extend({
  approvalId: ApprovalIdSchema,
  revision: z.int().min(1),
  state: z.enum([
    'pending',
    'approved',
    'declined',
    'claimed',
    'expired',
    'stale',
  ]),
  createdAt: IsoSchema,
  expiresAt: IsoSchema,
  answer: z
    .strictObject({
      decision: z.enum(['approved', 'declined']),
      alwaysAllow: z.boolean(),
      at: IsoSchema,
    })
    .nullable(),
  grantExpiresAt: IsoSchema.nullable(),
  claimedBy: z.strictObject({ toolUseId: IdSchema, at: IsoSchema }).nullable(),
  closedAt: IsoSchema.nullable(),
  notices: z
    .array(
      z.strictObject({
        noticeId: z.string().max(400),
        deliveredAt: IsoSchema.nullable(),
      }),
    )
    .max(2),
}).superRefine((row, ctx) => {
  // Validate at read: a row's state must agree with its answer and claim,
  // so a hand-edited or garbled row never reads as a live grant.
  const approved = row.answer?.decision === 'approved';
  // Always allow is an Approve (S6d); a Decline never carries it.
  const alwaysAllowOk = row.answer?.alwaysAllow !== true || approved;
  // No row lives longer than the store gives it: an edited expiry never
  // makes a request or a grant outlive its 24 h.
  const ttl = BOT_APPROVAL_LIMITS.ttlMs;
  const lifetimeOk =
    Date.parse(row.expiresAt) <= Date.parse(row.createdAt) + ttl &&
    (row.grantExpiresAt === null ||
      (row.answer !== null &&
        Date.parse(row.grantExpiresAt) <= Date.parse(row.answer.at) + ttl));
  const ok =
    row.state === 'pending'
      ? row.answer === null && row.claimedBy === null && row.closedAt === null
      : row.state === 'approved'
        ? approved && row.grantExpiresAt !== null && row.claimedBy === null
        : row.state === 'declined'
          ? row.answer?.decision === 'declined' && row.claimedBy === null
          : row.state === 'claimed'
            ? approved && row.claimedBy !== null
            : row.claimedBy === null && row.closedAt !== null;
  if (
    !ok ||
    !lifetimeOk ||
    !alwaysAllowOk ||
    botApprovalCallBytes(row.call) > BOT_APPROVAL_LIMITS.callBytes
  )
    ctx.addIssue({ code: 'custom', message: 'inconsistent approval row' });
});
export type BotApprovalRow = z.infer<typeof BotApprovalRowSchema>;

/** Every write is checked against this too, so a bad row is never stored. */
export const BotApprovalFileSchema = z
  .strictObject({
    version: z.literal(BOT_APPROVALS_VERSION),
    approvals: z.array(BotApprovalRowSchema),
  })
  .superRefine((file, ctx) => {
    // A copied row would be a second grant for one Approve.
    const ids = new Set(file.approvals.map((row) => row.approvalId));
    if (ids.size !== file.approvals.length)
      ctx.addIssue({ code: 'custom', message: 'duplicate approval id' });
  });

/*
 * CAN-10157 (Bot modes S6d): mode exceptions ("Always allow"), kept in
 * `bot-mode-exceptions.json` beside the approvals file. Each lets one Bot
 * run one action key without asking, in the workspace context it was
 * granted in. It is made only from an approved row, never from the
 * answerer's input, and lifts only "needs approval" (R9).
 */
export const BOT_MODE_EXCEPTIONS_VERSION = 1;
export const BOT_MODE_EXCEPTION_LIMIT = 500;

/**
 * The classes an exception may lift: the ones a mode can ask about. Never
 * `read` (nothing to lift), `shell` or `unclassified`.
 */
const BOT_MODE_EXCEPTABLE_CLASSES: ReadonlySet<string> = new Set([
  'local-change',
  'external',
  'merge',
  'send-message',
  'share-settings-delete',
]);

/**
 * The action key prefix of a Bot's native or MCP tool call held for approval
 * (CAN-10415): `native:<tool name>`. The gate never looks such a key up as
 * an exception.
 */
export const BOT_NATIVE_ACTION_KEY_PREFIX = 'native:';

/**
 * Whether Always allow may cover `actionKey` of `actionClass`. An untrusted
 * RunCheck plan follows the shell row, so its key is never exceptable
 * whatever class it is stored with; nor is a native call's (CAN-10415),
 * which the gate grants only once per Approve.
 */
export function isBotModeExceptable(
  actionClass: string,
  actionKey: string,
): boolean {
  return (
    BOT_MODE_EXCEPTABLE_CLASSES.has(actionClass) &&
    !actionKey.endsWith('.untrusted') &&
    !actionKey.startsWith(BOT_NATIVE_ACTION_KEY_PREFIX)
  );
}

export const BotModeExceptionSchema = z
  .strictObject({
    botId: IdSchema,
    actionKey: IdSchema,
    actionClass: z.string().min(1).max(64),
    scope: ContextSchema,
    /** The approval whose Always allow made it. */
    approvalId: ApprovalIdSchema,
    createdAt: IsoSchema,
  })
  .refine((exception) =>
    isBotModeExceptable(exception.actionClass, exception.actionKey),
  );
export type BotModeException = z.infer<typeof BotModeExceptionSchema>;

/** One exception per Bot, action key and scope. */
export function botModeExceptionKey(
  exception: Pick<BotModeException, 'botId' | 'actionKey' | 'scope'>,
): string {
  return JSON.stringify([
    exception.botId,
    exception.actionKey,
    exception.scope.kind,
    exception.scope.kind === 'organization'
      ? exception.scope.organizationId
      : null,
  ]);
}

export const BotModeExceptionsFileSchema = z
  .strictObject({
    version: z.literal(BOT_MODE_EXCEPTIONS_VERSION),
    exceptions: z.array(BotModeExceptionSchema).max(BOT_MODE_EXCEPTION_LIMIT),
  })
  .superRefine((file, ctx) => {
    const keys = new Set(file.exceptions.map(botModeExceptionKey));
    if (keys.size !== file.exceptions.length)
      ctx.addIssue({ code: 'custom', message: 'duplicate exception' });
  });

/*
 * CAN-10157 (Bot modes S6b): the wire shapes of `core.bots.approvals.*`.
 * Each result is the store's transition result, so the daemon and main's
 * in-process fallback answer alike.
 */
const ToolUseIdSchema = IdSchema.nullable();

// CAN-9905: the caller supplies the observed call only. The daemon obtains
// mode and ownership facts separately from its connected desktop owner.
export const BotToolCheckParamsSchema = z.strictObject({
  chat: ChatSchema,
  toolName: IdSchema,
  toolInput: canopyJsonValueSchemaWithin(1024 * 1024),
  toolUseId: ToolUseIdSchema,
});
export const BotToolCheckResultSchema = z.strictObject({
  refusal: z.string().min(1).max(2048).nullable(),
});
export const BotToolFactsSchema = z.strictObject({
  chat: ChatSchema,
  enabled: z.boolean(),
  shell: z.boolean(),
  accountId: IdSchema.nullable(),
  context: ContextSchema,
  mode: z.enum(BOT_MODES),
  origins: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('floor'),
      egress: z.literal('held').optional(),
    }),
    z.strictObject({
      kind: z.literal('set'),
      bots: z
        .array(
          z.strictObject({
            botId: BotIdSchema,
            mode: z.enum(BOT_MODES),
          }),
        )
        .max(BOT_MODE_ORIGINS_MAX),
    }),
  ]),
});
export type BotToolCheckParams = z.infer<typeof BotToolCheckParamsSchema>;
export type BotToolCheckResult = z.infer<typeof BotToolCheckResultSchema>;
export type BotToolFacts = z.infer<typeof BotToolFactsSchema>;

export const BotApprovalResolveParamsSchema = z.strictObject({
  request: BotApprovalRequestSchema,
  toolUseId: ToolUseIdSchema,
});
export const BotApprovalResolveResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.enum(['claimed', 'approved', 'declined']),
    approvalId: ApprovalIdSchema,
  }),
  z.strictObject({
    kind: z.literal('awaiting'),
    approvalId: ApprovalIdSchema,
    created: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('cannot_queue'),
    reason: z.enum(['too_large', 'quota', 'no_tool_use_id']),
  }),
]);

export const BotApprovalClaimParamsSchema = z.strictObject({
  approvalId: ApprovalIdSchema,
  botId: IdSchema,
  chat: ChatSchema,
  contextKey: Sha256Schema,
  toolUseId: ToolUseIdSchema,
  /** The action-runs ledger records this action, so a re-delivery replays. */
  replayable: z.boolean(),
});
export const BotApprovalClaimResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('claimed'),
    row: BotApprovalRowSchema,
    replay: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('refused'),
    reason: z.enum([
      'not_found',
      'context_changed',
      'not_approved',
      'already_used',
      'no_tool_use_id',
    ]),
  }),
]);

export const BotApprovalAnswerParamsSchema = z.strictObject({
  approvalId: ApprovalIdSchema,
  expectedRevision: z.int().min(0),
  decision: z.enum(['approved', 'declined']),
  /** S6d: Approve and save a mode exception for the row's action. */
  alwaysAllow: z.boolean().optional(),
});
export const BotApprovalAnswerResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('ok'),
    row: BotApprovalRowSchema,
    notice: z.string().max(400).nullable(),
  }),
  z.strictObject({
    kind: z.enum(['changed', 'already_answered', 'expired', 'not_eligible']),
    row: BotApprovalRowSchema,
  }),
  z.strictObject({ kind: z.literal('not_found') }),
]);

export const BotApprovalListParamsSchema = z.strictObject({
  /** Only this chat's rows; every row when absent. */
  chat: ChatSchema.optional(),
  /** S6d: only the mode exceptions; `approvals` is then empty. */
  only: z.literal('exceptions').optional(),
});
export const BotApprovalListResultSchema = z.strictObject({
  approvals: z.array(BotApprovalRowSchema),
  exceptions: z.array(BotModeExceptionSchema).optional(),
});

export type BotApprovalResolveParams = z.infer<
  typeof BotApprovalResolveParamsSchema
>;
export type BotApprovalResolveResult = z.infer<
  typeof BotApprovalResolveResultSchema
>;
export type BotApprovalClaimParams = z.infer<
  typeof BotApprovalClaimParamsSchema
>;
export type BotApprovalClaimResult = z.infer<
  typeof BotApprovalClaimResultSchema
>;
export type BotApprovalAnswerParams = z.infer<
  typeof BotApprovalAnswerParamsSchema
>;
export type BotApprovalAnswerResult = z.infer<
  typeof BotApprovalAnswerResultSchema
>;
export type BotApprovalListParams = z.infer<typeof BotApprovalListParamsSchema>;
export type BotApprovalListResult = z.infer<typeof BotApprovalListResultSchema>;
