import { z } from 'zod';

import { BotIdSchema } from './record';
import { BotWorkItemIdSchema } from './work';

export const BOT_DECISIONS_VERSION = 1;

export const BOT_DECISION_LIMITS = Object.freeze({
  openPerBot: 25,
  retainedPerBot: 200,
  titleChars: 120,
  summaryChars: 280,
  blocksChars: 500,
  contextChars: 8000,
  recommendationChars: 4000,
  questions: 10,
  questionPromptChars: 1000,
  optionsMin: 2,
  optionsMax: 8,
  optionLabelChars: 200,
  optionDetailChars: 2000,
  artifacts: 20,
  artifactLabelChars: 120,
  artifactPathChars: 1024,
  urlChars: 2048,
  workItems: 10,
  noteChars: 4000,
  comments: 10,
  commentChars: 2000,
  screenIdChars: 128,
  screenTitleChars: 200,
  artifactReadBytes: 2_000_000,
  withdrawReasonChars: 500,
  answers: 20,
  receipts: 200,
});

export const BOT_DECISION_WATCHER_KIND = 'Bot decision';

export function isBotDecisionWatcher(
  watcherFired: { readonly kind?: unknown } | undefined,
): boolean {
  return watcherFired?.kind === BOT_DECISION_WATCHER_KIND;
}

const IsoSchema = z.iso.datetime();
const IdSchema = z.string().min(1).max(256);
const RequestKeySchema = z.string().min(1).max(256);
const text = (max: number): z.ZodString =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim().length > 0, 'Text must not be blank.');

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function isRelativePath(path: string): boolean {
  if (path.length === 0 || path.includes('\0') || path.includes('\\'))
    return false;
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false;
  return path.split('/').every((segment) => segment !== '..');
}

const HttpsUrlSchema = z
  .string()
  .min(1)
  .max(BOT_DECISION_LIMITS.urlChars)
  .refine(isHttpsUrl, { message: 'A link must be an https URL.' });

export const BotDecisionIdSchema = z
  .string()
  .regex(
    /^bot_decision_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
export type BotDecisionId = z.infer<typeof BotDecisionIdSchema>;

export const BotDecisionChoiceIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, {
    message:
      'An ID is 1 to 64 lowercase letters, digits, hyphens or underscores.',
  });

export const BotDecisionOptionSchema = z.strictObject({
  id: BotDecisionChoiceIdSchema,
  label: text(BOT_DECISION_LIMITS.optionLabelChars),
  detail: text(BOT_DECISION_LIMITS.optionDetailChars).optional(),
  recommended: z.literal(true).optional(),
});
export type BotDecisionOption = z.infer<typeof BotDecisionOptionSchema>;

export const BotDecisionQuestionSchema = z
  .strictObject({
    id: BotDecisionChoiceIdSchema,
    prompt: text(BOT_DECISION_LIMITS.questionPromptChars),
    options: z
      .array(BotDecisionOptionSchema)
      .min(BOT_DECISION_LIMITS.optionsMin)
      .max(BOT_DECISION_LIMITS.optionsMax),
  })
  .refine(
    (question) =>
      new Set(question.options.map((option) => option.id)).size ===
      question.options.length,
    { message: 'Option IDs must be unique within a question.' },
  )
  .refine(
    (question) =>
      question.options.filter((option) => option.recommended === true)
        .length === 1,
    { message: 'Mark exactly one option of each question as recommended.' },
  );
export type BotDecisionQuestion = z.infer<typeof BotDecisionQuestionSchema>;

const ArtifactLabelSchema = text(BOT_DECISION_LIMITS.artifactLabelChars);

export const BotDecisionArtifactSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('file'),
    path: z
      .string()
      .min(1)
      .max(BOT_DECISION_LIMITS.artifactPathChars)
      .refine(isRelativePath, {
        message:
          'A file artifact is a path relative to the linked worktree or the Bot home folder.',
      }),
    label: ArtifactLabelSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('pull_request'),
    url: HttpsUrlSchema,
    label: ArtifactLabelSchema.optional(),
  }),
]);
export type BotDecisionArtifact = z.infer<typeof BotDecisionArtifactSchema>;

export const BotDecisionChatAddressSchema = z.strictObject({
  projectId: IdSchema,
  worktreeId: IdSchema,
  chatId: IdSchema,
});
export type BotDecisionChatAddress = z.infer<
  typeof BotDecisionChatAddressSchema
>;

export const BotDecisionLinksSchema = z.strictObject({
  ticket: z
    .strictObject({
      url: HttpsUrlSchema,
      label: ArtifactLabelSchema.optional(),
    })
    .optional(),
  worktree: z
    .strictObject({ projectId: IdSchema, taskId: IdSchema })
    .optional(),
  workItemIds: z
    .array(BotWorkItemIdSchema)
    .max(BOT_DECISION_LIMITS.workItems)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'Name each work item once.',
    })
    .optional(),
});
export type BotDecisionLinks = z.infer<typeof BotDecisionLinksSchema>;

const questionIdsUnique = (
  questions: readonly BotDecisionQuestion[],
): boolean =>
  new Set(questions.map((question) => question.id)).size === questions.length;

const QuestionsSchema = z
  .array(BotDecisionQuestionSchema)
  .min(1)
  .max(BOT_DECISION_LIMITS.questions)
  .refine(questionIdsUnique, { message: 'Question IDs must be unique.' });

export const BotDecisionContentSchema = z.strictObject({
  title: text(BOT_DECISION_LIMITS.titleChars),
  summary: text(BOT_DECISION_LIMITS.summaryChars),
  blocks: text(BOT_DECISION_LIMITS.blocksChars),
  context: text(BOT_DECISION_LIMITS.contextChars),
  recommendation: text(BOT_DECISION_LIMITS.recommendationChars),
  questions: QuestionsSchema,
  artifacts: z
    .array(BotDecisionArtifactSchema)
    .max(BOT_DECISION_LIMITS.artifacts)
    .default([]),
  links: BotDecisionLinksSchema.default({}),
});
export type BotDecisionContent = z.output<typeof BotDecisionContentSchema>;
export type BotDecisionContentInput = z.input<typeof BotDecisionContentSchema>;

export const BotDecisionPatchSchema = z
  .strictObject({
    title: BotDecisionContentSchema.shape.title.optional(),
    summary: BotDecisionContentSchema.shape.summary.optional(),
    blocks: BotDecisionContentSchema.shape.blocks.optional(),
    context: BotDecisionContentSchema.shape.context.optional(),
    recommendation: BotDecisionContentSchema.shape.recommendation.optional(),
    questions: QuestionsSchema.optional(),
    artifacts: z
      .array(BotDecisionArtifactSchema)
      .max(BOT_DECISION_LIMITS.artifacts)
      .optional(),
    links: BotDecisionLinksSchema.optional(),
  })
  .refine(
    (patch) => Object.values(patch).some((value) => value !== undefined),
    { message: 'A decision update changes at least one field.' },
  );
export type BotDecisionPatch = z.output<typeof BotDecisionPatchSchema>;

const NoteSchema = text(BOT_DECISION_LIMITS.noteChars);

export const BotDecisionCommentSchema = z.strictObject({
  artifactPath: z
    .string()
    .min(1)
    .max(BOT_DECISION_LIMITS.artifactPathChars)
    .refine(isRelativePath, { message: 'Name a file artifact by its path.' }),
  screenIndex: z.int().min(1).max(1000).optional(),
  screenId: z.string().min(1).max(BOT_DECISION_LIMITS.screenIdChars).optional(),
  screenTitle: text(BOT_DECISION_LIMITS.screenTitleChars).optional(),
  text: text(BOT_DECISION_LIMITS.commentChars),
});
export type BotDecisionComment = z.infer<typeof BotDecisionCommentSchema>;

const CommentsSchema = z
  .array(BotDecisionCommentSchema)
  .min(1)
  .max(BOT_DECISION_LIMITS.comments)
  .optional();

export const BotDecisionPickSchema = z.strictObject({
  questionId: BotDecisionChoiceIdSchema,
  optionId: BotDecisionChoiceIdSchema,
});
export type BotDecisionPick = z.infer<typeof BotDecisionPickSchema>;

export const BOT_DECISION_ANSWER_KINDS = [
  'approve_recommended',
  'approve_with_changes',
  'hold',
  'snooze',
] as const;
export type BotDecisionAnswerKind = (typeof BOT_DECISION_ANSWER_KINDS)[number];

export const BotDecisionAnswerSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('approve_recommended'),
    note: NoteSchema.optional(),
    comments: CommentsSchema,
  }),
  z.strictObject({
    kind: z.literal('approve_with_changes'),
    picks: z
      .array(BotDecisionPickSchema)
      .min(1)
      .max(BOT_DECISION_LIMITS.questions)
      .refine(
        (picks) =>
          new Set(picks.map((pick) => pick.questionId)).size === picks.length,
        { message: 'Pick at most one option per question.' },
      ),
    note: NoteSchema.optional(),
    comments: CommentsSchema,
  }),
  z.strictObject({
    kind: z.literal('hold'),
    note: NoteSchema.optional(),
    comments: CommentsSchema,
  }),
  z.strictObject({
    kind: z.literal('snooze'),
    until: IsoSchema,
    note: NoteSchema.optional(),
    comments: CommentsSchema,
  }),
]);
export type BotDecisionAnswer = z.infer<typeof BotDecisionAnswerSchema>;

export const BOT_DECISION_STATES = [
  'open',
  'held',
  'answered',
  'withdrawn',
  'replaced',
] as const;
export const BotDecisionStateSchema = z.enum(BOT_DECISION_STATES);
export type BotDecisionState = z.infer<typeof BotDecisionStateSchema>;

export const BOT_DECISION_ANSWERABLE_STATES: readonly BotDecisionState[] =
  Object.freeze(['open', 'held']);

export const BotDecisionDeliverySchema = z.strictObject({
  userMessageId: IdSchema,
  state: z.enum(['pending', 'delivered', 'undeliverable']),
  attempts: z.int().min(0),
  deliveredAt: IsoSchema.nullable(),
});
export type BotDecisionDelivery = z.infer<typeof BotDecisionDeliverySchema>;

export const BotDecisionAnswerOriginSchema = z.enum([
  'this_computer',
  'paired_device',
]);
export type BotDecisionAnswerOrigin = z.infer<
  typeof BotDecisionAnswerOriginSchema
>;

export const BotDecisionAnswerEntrySchema = z.strictObject({
  answer: BotDecisionAnswerSchema,
  answeredBy: z.literal('person'),
  answeredFrom: BotDecisionAnswerOriginSchema.optional(),
  answeredAt: IsoSchema,
  revision: z.int().min(1),
  delivery: BotDecisionDeliverySchema,
});
export type BotDecisionAnswerEntry = z.infer<
  typeof BotDecisionAnswerEntrySchema
>;

export const BotDecisionRecordSchema = z.strictObject({
  decisionId: BotDecisionIdSchema,
  botId: BotIdSchema,
  state: BotDecisionStateSchema,
  revision: z.int().min(1),
  content: BotDecisionContentSchema,
  openedBy: z.literal('bot'),
  openedIn: BotDecisionChatAddressSchema,
  openedAt: IsoSchema,
  updatedAt: IsoSchema,
  closedAt: IsoSchema.nullable(),
  snoozedUntil: IsoSchema.nullable(),
  replaces: BotDecisionIdSchema.nullable(),
  replacedBy: BotDecisionIdSchema.nullable(),
  withdrawReason: text(BOT_DECISION_LIMITS.withdrawReasonChars).nullable(),
  answers: z
    .array(BotDecisionAnswerEntrySchema)
    .max(BOT_DECISION_LIMITS.answers),
});
export type BotDecisionRecord = z.infer<typeof BotDecisionRecordSchema>;

export const BotDecisionReceiptSchema = z.strictObject({
  key: RequestKeySchema,
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  decisionId: BotDecisionIdSchema,
  userMessageId: IdSchema.optional(),
});
export type BotDecisionReceipt = z.infer<typeof BotDecisionReceiptSchema>;

export const BotDecisionsFileSchema = z.strictObject({
  version: z.literal(BOT_DECISIONS_VERSION),
  decisions: z.array(BotDecisionRecordSchema),
  receipts: z
    .array(BotDecisionReceiptSchema)
    .max(BOT_DECISION_LIMITS.receipts)
    .default([]),
});
export type BotDecisionsFile = z.infer<typeof BotDecisionsFileSchema>;

export const BotDecisionViewSchema = BotDecisionRecordSchema.extend({
  waitedMs: z.int().min(0),
});
export type BotDecisionView = z.infer<typeof BotDecisionViewSchema>;

export const BotWorkDecisionWaitsSchema = z.object({
  waitingItemIds: z.array(BotWorkItemIdSchema),
  attentionItemIds: z.array(BotWorkItemIdSchema),
});
export type BotWorkDecisionWaits = z.infer<typeof BotWorkDecisionWaitsSchema>;

export function botWorkDecisionWaits(
  decisions: readonly BotDecisionView[],
  now: number,
): BotWorkDecisionWaits {
  const waiting = new Set<string>();
  const attention = new Set<string>();
  for (const { state, snoozedUntil, content } of decisions) {
    if (state !== 'open' && state !== 'held') continue;
    const snoozed = snoozedUntil !== null && Date.parse(snoozedUntil) > now;
    for (const itemId of content.links.workItemIds ?? []) {
      waiting.add(itemId);
      if (state === 'open' && !snoozed) attention.add(itemId);
    }
  }
  return {
    waitingItemIds: [...waiting],
    attentionItemIds: [...attention],
  };
}

export const BotDecisionOpenChangeSchema = z.strictObject({
  kind: z.literal('open'),
  openedIn: BotDecisionChatAddressSchema,
  content: BotDecisionContentSchema,
  replaces: BotDecisionIdSchema.optional(),
});

export const BotDecisionUpdateChangeSchema = z.strictObject({
  kind: z.literal('update'),
  decisionId: BotDecisionIdSchema,
  expectedRevision: z.int().min(1).optional(),
  patch: BotDecisionPatchSchema,
});

export const BotDecisionWithdrawChangeSchema = z.strictObject({
  kind: z.literal('withdraw'),
  decisionId: BotDecisionIdSchema,
  reason: text(BOT_DECISION_LIMITS.withdrawReasonChars).optional(),
});

export const BotDecisionChangeSchema = z.discriminatedUnion('kind', [
  BotDecisionOpenChangeSchema,
  BotDecisionUpdateChangeSchema,
  BotDecisionWithdrawChangeSchema,
]);
export type BotDecisionChange = z.output<typeof BotDecisionChangeSchema>;

export const BotDecisionsListParamsSchema = z.strictObject({
  botId: BotIdSchema.optional(),
  status: z.enum(['open', 'closed', 'all']).optional(),
});
export type BotDecisionsListParams = z.infer<
  typeof BotDecisionsListParamsSchema
>;
export const BotDecisionsListResultSchema = z.strictObject({
  decisions: z.array(BotDecisionViewSchema),
});
export type BotDecisionsListResult = z.infer<
  typeof BotDecisionsListResultSchema
>;

export const BotDecisionsApplyParamsSchema = z.strictObject({
  botId: BotIdSchema,
  requestKey: RequestKeySchema,
  change: BotDecisionChangeSchema,
});
export type BotDecisionsApplyParams = z.input<
  typeof BotDecisionsApplyParamsSchema
>;
export const BotDecisionsApplyResultSchema = z.strictObject({
  decision: BotDecisionViewSchema,
  replaced: BotDecisionViewSchema.nullable(),
});
export type BotDecisionsApplyResult = z.infer<
  typeof BotDecisionsApplyResultSchema
>;

export const BotDecisionsAnswerParamsSchema = z.strictObject({
  botId: BotIdSchema,
  decisionId: BotDecisionIdSchema,
  expectedRevision: z.int().min(1),
  requestKey: RequestKeySchema,
  answer: BotDecisionAnswerSchema,
  answeredFrom: BotDecisionAnswerOriginSchema.optional(),
});
export type BotDecisionsAnswerParams = z.infer<
  typeof BotDecisionsAnswerParamsSchema
>;
export const BotDecisionsAnswerResultSchema = z.strictObject({
  decision: BotDecisionViewSchema,
  delivery: z.enum(['delivered', 'pending', 'undeliverable']),
});
export type BotDecisionsAnswerResult = z.infer<
  typeof BotDecisionsAnswerResultSchema
>;

export const BOT_DECISION_ARTIFACT_FORMATS = [
  'html',
  'markdown',
  'text',
] as const;
export type BotDecisionArtifactFormat =
  (typeof BOT_DECISION_ARTIFACT_FORMATS)[number];

export const BotDecisionsReadArtifactParamsSchema = z.strictObject({
  botId: BotIdSchema,
  decisionId: BotDecisionIdSchema,
  path: z
    .string()
    .min(1)
    .max(BOT_DECISION_LIMITS.artifactPathChars)
    .refine(isRelativePath, {
      message: 'An artifact path is relative to its decision’s folder.',
    }),
});
export type BotDecisionsReadArtifactParams = z.infer<
  typeof BotDecisionsReadArtifactParamsSchema
>;
export const BotDecisionsReadArtifactResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('ok'),
      format: z.enum(BOT_DECISION_ARTIFACT_FORMATS),
      content: z.string().max(BOT_DECISION_LIMITS.artifactReadBytes),
    }),
    z.strictObject({
      status: z.literal('unreadable'),
      reason: z.enum(['not_found', 'too_large', 'unsupported']),
    }),
  ],
);
export type BotDecisionsReadArtifactResult = z.infer<
  typeof BotDecisionsReadArtifactResultSchema
>;

export function botDecisionArtifactFormat(
  path: string,
): BotDecisionArtifactFormat | null {
  const lower = path.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'markdown';
  if (lower.endsWith('.txt')) return 'text';
  return null;
}

export const BOT_DECISION_REFUSALS = [
  'decision_not_found',
  'revision_conflict',
  'not_open',
  'open_limit',
  'invalid_change',
  'invalid_answer',
] as const;
export type BotDecisionRefusal = (typeof BOT_DECISION_REFUSALS)[number];
