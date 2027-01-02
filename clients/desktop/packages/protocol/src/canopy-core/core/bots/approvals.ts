import { z } from 'zod';

import { BOT_MODE_ORIGINS_MAX } from '../../../bots/bot-mode-origins';
import { BotIdSchema } from './record';
import { BOT_MODES } from '../../../bots/bot-mode';
import { canopyJsonValueSchemaWithin } from '../../errors';

export const BOT_APPROVALS_VERSION = 1;
export const BOT_APPROVAL_LIMITS = Object.freeze({
  openPerChat: 5,
  open: 50,
  callBytes: 16 * 1024,
  ttlMs: 24 * 60 * 60 * 1000,
  closedRetentionMs: 7 * 24 * 60 * 60 * 1000,
  closedKept: 200,
});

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

export const BOT_UPLOAD_ACTION_KEYS = Object.freeze([
  'browser.upload_files',
  'browser.drop_files',
] as const);
export type BotUploadActionKey = (typeof BOT_UPLOAD_ACTION_KEYS)[number];

export function isBotUploadActionKey(
  actionKey: string | null,
): actionKey is BotUploadActionKey {
  return BOT_UPLOAD_ACTION_KEYS.some((key) => key === actionKey);
}
export const BOT_UPLOAD_FILES_MAX = 100;

const OriginSchema = z.string().min(1).max(2048);
const UploadPathSchema = z.string().min(1).max(4096);
const UploadRulePathSchema = UploadPathSchema.refine(
  (path) => path.endsWith('/**') && !path.slice(0, -3).includes('*'),
);

export const BotApprovalUploadSchema = z.strictObject({
  origin: OriginSchema,
  topOrigin: OriginSchema,
  files: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(1024),
        displayPath: UploadPathSchema,
        sizeBytes: z.int().min(0),
      }),
    )
    .min(1)
    .max(BOT_UPLOAD_FILES_MAX),
});
export type BotApprovalUpload = z.infer<typeof BotApprovalUploadSchema>;

const BotApprovalRequestObjectSchema = z.strictObject({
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
  upload: BotApprovalUploadSchema.optional(),
});

function uploadRequestOk(
  request: z.infer<typeof BotApprovalRequestObjectSchema>,
): boolean {
  return (
    request.upload === undefined ||
    (request.surface === 'app-action' &&
      isBotUploadActionKey(request.actionKey))
  );
}

export const BotApprovalRequestSchema =
  BotApprovalRequestObjectSchema.refine(uploadRequestOk);
export type BotApprovalRequest = z.infer<typeof BotApprovalRequestSchema>;

export function botUploadFolderChoices(
  upload: Pick<BotApprovalUpload, 'files'>,
): string[] {
  const folders = upload.files.map((file) => {
    const parts = file.displayPath.split('/');
    if (
      parts.length < 2 ||
      !parts.every((part) => part !== '' && part !== '.' && part !== '..')
    )
      return [];
    const folder = parts.slice(0, -1);
    const wildcard = folder.findIndex((part) => part.includes('*'));
    return wildcard === -1 ? folder : folder.slice(0, wildcard);
  });
  const first = folders[0] ?? [];
  let shared = first.length;
  for (const parts of folders)
    for (let index = 0; index < shared; index++)
      if (parts[index] !== first[index]) {
        shared = index;
        break;
      }
  const choices: string[] = [];
  for (let depth = shared; depth > 0; depth--)
    choices.push(first.slice(0, depth).join('/'));
  return choices;
}

export function botUploadFolderPattern(folder: string): string {
  return `${folder}/**`;
}

const ApprovalIdSchema = z.string().regex(/^bot_approval_[0-9a-f-]{36}$/);

export const BotApprovalRowSchema = BotApprovalRequestObjectSchema.extend({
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
      uploadFolder: UploadPathSchema.nullable().optional(),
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
  const approved = row.answer?.decision === 'approved';
  const alwaysAllowOk = row.answer?.alwaysAllow !== true || approved;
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
    !uploadRequestOk(row) ||
    botApprovalCallBytes(row.call) > BOT_APPROVAL_LIMITS.callBytes
  )
    ctx.addIssue({ code: 'custom', message: 'inconsistent approval row' });
});
export type BotApprovalRow = z.infer<typeof BotApprovalRowSchema>;

export const BotApprovalFileSchema = z
  .strictObject({
    version: z.literal(BOT_APPROVALS_VERSION),
    approvals: z.array(BotApprovalRowSchema),
  })
  .superRefine((file, ctx) => {
    const ids = new Set(file.approvals.map((row) => row.approvalId));
    if (ids.size !== file.approvals.length)
      ctx.addIssue({ code: 'custom', message: 'duplicate approval id' });
  });

export const BOT_MODE_EXCEPTIONS_VERSION = 1;
export const BOT_MODE_EXCEPTION_LIMIT = 500;

const BOT_MODE_EXCEPTABLE_CLASSES: ReadonlySet<string> = new Set([
  'local-change',
  'external',
  'merge',
  'send-message',
  'share-settings-delete',
]);

export const BOT_NATIVE_ACTION_KEY_PREFIX = 'native:';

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
    approvalId: ApprovalIdSchema,
    createdAt: IsoSchema,
  })
  .refine((exception) =>
    isBotModeExceptable(exception.actionClass, exception.actionKey),
  );
export type BotModeException = z.infer<typeof BotModeExceptionSchema>;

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

export const BOT_UPLOAD_RULES_VERSION = 1;
export const BOT_UPLOAD_RULE_LIMIT = 500;

const UploadRuleIdSchema = z.string().regex(/^bot_upload_rule_[0-9a-f-]{36}$/);

export const BotUploadRuleSchema = z.strictObject({
  ruleId: UploadRuleIdSchema,
  botId: IdSchema,
  origin: OriginSchema,
  path: UploadRulePathSchema.optional(),
  scope: ContextSchema,
  approvalId: ApprovalIdSchema,
  createdAt: IsoSchema,
});
export type BotUploadRule = z.infer<typeof BotUploadRuleSchema>;

export function sameBotRuleScope(
  a: BotUploadRule['scope'],
  b: BotUploadRule['scope'],
): boolean {
  return a.kind === 'organization'
    ? b.kind === 'organization' && a.organizationId === b.organizationId
    : b.kind === 'personal';
}

export function botUploadRuleKey(
  rule: Pick<BotUploadRule, 'botId' | 'origin' | 'path' | 'scope'>,
): string {
  return JSON.stringify([
    rule.botId,
    rule.origin,
    rule.path ?? null,
    rule.scope.kind,
    rule.scope.kind === 'organization' ? rule.scope.organizationId : null,
  ]);
}

export const BotUploadRulesFileSchema = z
  .strictObject({
    version: z.literal(BOT_UPLOAD_RULES_VERSION),
    rules: z.array(BotUploadRuleSchema).max(BOT_UPLOAD_RULE_LIMIT),
  })
  .superRefine((file, ctx) => {
    const ids = new Set(file.rules.map((rule) => rule.ruleId));
    const keys = new Set(file.rules.map(botUploadRuleKey));
    if (ids.size !== file.rules.length || keys.size !== file.rules.length)
      ctx.addIssue({ code: 'custom', message: 'duplicate upload rule' });
  });

export const BotModeExceptionRuleTargetSchema = z.strictObject({
  kind: z.literal('mode-exception'),
  botId: IdSchema,
  actionKey: IdSchema,
  scope: ContextSchema,
});
export const BotUploadRuleTargetSchema = z.strictObject({
  kind: z.literal('upload'),
  ruleId: UploadRuleIdSchema,
  scope: ContextSchema,
});
export const BotApprovalRemoveRuleParamsSchema = z.strictObject({
  rule: z.discriminatedUnion('kind', [
    BotModeExceptionRuleTargetSchema,
    BotUploadRuleTargetSchema,
  ]),
});
export const BotApprovalRemoveRuleResultSchema = z.strictObject({
  kind: z.enum(['removed', 'not_found']),
});
export type BotApprovalRemoveRuleParams = z.infer<
  typeof BotApprovalRemoveRuleParamsSchema
>;
export type BotApprovalRemoveRuleResult = z.infer<
  typeof BotApprovalRemoveRuleResultSchema
>;

const ToolUseIdSchema = IdSchema.nullable();

export const BotToolCheckParamsSchema = z.strictObject({
  chat: ChatSchema,
  toolName: IdSchema,
  toolInput: canopyJsonValueSchemaWithin(1024 * 1024),
  toolUseId: ToolUseIdSchema,
});
export const BotToolCheckResultSchema = z.strictObject({
  refusal: z.string().min(1).max(2048).nullable(),
});
export const BotTurnOriginsSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('floor'),
    egress: z.literal('held').optional(),
  }),
  z.strictObject({
    kind: z.literal('set'),
    origins: z.array(BotIdSchema).max(BOT_MODE_ORIGINS_MAX),
  }),
]);
export type BotTurnOrigins = z.infer<typeof BotTurnOriginsSchema>;
export const BotToolFactsSchema = z.strictObject({
  chat: ChatSchema,
  enabled: z.boolean(),
  shell: z.boolean(),
  accountId: IdSchema.nullable(),
  context: ContextSchema,
  mode: z.enum(BOT_MODES),
  orgLimited: z.boolean().optional(),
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
  alwaysAllow: z.boolean().optional(),
  uploadFolder: UploadPathSchema.nullable().optional(),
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
  chat: ChatSchema.optional(),
  only: z.literal('exceptions').optional(),
});
export const BotApprovalListResultSchema = z.strictObject({
  approvals: z.array(BotApprovalRowSchema),
  exceptions: z.array(BotModeExceptionSchema).optional(),
  uploadRules: z.array(BotUploadRuleSchema).optional(),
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
