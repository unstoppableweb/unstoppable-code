import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { approvalSafetyDeniedInfoSchema } from '@canopy/protocol/approvals';
import {
  CORE_APPROVAL_PENDING_QUERY_DEFINITIONS,
  CORE_APPROVAL_PENDING_STREAM_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  CORE_STREAM_DEFINITIONS,
  CoreChatApprovalResolutionInfoSchema,
  CoreChatInitiatedChangeSchema,
  CoreChatModelConfigSchema,
  CoreChatPendingQuestionSchema,
  CoreChatRuntimeSummarySchema,
  CoreChatSavedTabSchema,
  CoreChatTabFactsSchema,
  CoreChatTabSettingsSchema,
  CoreChatTabSummarySchema,
} from '@canopy/protocol/canopy-core';
import { CHAT_THINKING_LEVELS } from '@canopy/protocol/thinking';
import { LIVE_TURN_STATUSES } from './chat-host-reads';

export const SHOWN_SCHEMAS = {
  'core.chat.list': CORE_QUERY_DEFINITIONS['core.chat.list'].result,
  'core.chat.transcript.page':
    CORE_QUERY_DEFINITIONS['core.chat.transcript.page'].result,
  'core.chat.snapshot.get':
    CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'].result,
  'core.chat.events': CORE_STREAM_DEFINITIONS['core.chat.events'].item,
  'core.chat.question.respond': CORE_QUERY_DEFINITIONS[
    'core.chat.snapshot.get'
  ].result.pick({
    pendingQuestions: true,
  }),
  'core.approval.pending.list':
    CORE_APPROVAL_PENDING_QUERY_DEFINITIONS['core.approval.pending.list'].result
      .shape.pending.element,
  'core.approval.pending.events':
    CORE_APPROVAL_PENDING_STREAM_DEFINITIONS['core.approval.pending.events']
      .item,
};

export type ShownOperation = keyof typeof SHOWN_SCHEMAS;

const listed = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

const isNumeric = (pattern: unknown): boolean =>
  typeof pattern === 'string' &&
  new RegExp(pattern).test('1') &&
  !new RegExp(pattern).test('a');

function fixedAt(schema: unknown, path = ''): string[] {
  if (!isRecord(schema)) return [];
  const { anyOf, oneOf, allOf, items, properties, pattern, format } = schema;
  const isText = schema.type === 'string';
  const words = [schema.const, ...listed(schema.enum)]
    .filter((word) => typeof word === 'string')
    .map((word) => word.replace(/\W/g, '\\$&'));
  if (
    format === 'date-time' ||
    isNumeric(pattern) ||
    (isText && path.endsWith('At'))
  )
    words.push('[\\d.:TZ+-]*');
  return [
    ...words.map((word) => `${path}=${word}`),
    ...[items, ...[anyOf, oneOf, allOf].flatMap(listed)].flatMap((part) =>
      fixedAt(part, path),
    ),
    ...Object.entries(isRecord(properties) ? properties : {}).flatMap(
      ([name, part]) => fixedAt(part, `${path}/${name}`),
    ),
    ...fixedAt(schema.additionalProperties, `${path}/[^/=]+`),
  ];
}

const SENDER_WORDS = '[^=]*/agentSent/(?:sender/)?(?:kind|projectType)=[a-z_]*';

const wordsAt = (
  path: string,
  schema: { toJSONSchema(options: { unrepresentable: 'any' }): unknown },
): string[] => fixedAt(schema.toJSONSchema({ unrepresentable: 'any' }), path);

const TAB = '/changes/(?:patch|tab)';

const modelWords = (path: string): string[] => [
  ...wordsAt(path, CoreChatModelConfigSchema),
  ...CHAT_THINKING_LEVELS.map((level) => `${path}/thinkingLevel=${level}`),
];

const liveWords = (): string[] => [
  ...modelWords(`${TAB}(?:/modelConfig)?`),
  ...wordsAt('/changes/question', answeredQuestions.unwrap().element),
  ...wordsAt('/changes/question', CoreChatPendingQuestionSchema),
  ...wordsAt(TAB, CoreChatTabSummarySchema),
  ...wordsAt(TAB, CoreChatTabSettingsSchema),
  ...wordsAt(TAB, CoreChatSavedTabSchema),
  ...wordsAt(
    `${TAB}/staleSession(?:Detected)?`,
    CoreChatTabFactsSchema.shape.staleSession,
  ),
  ...wordsAt('/changes/transcript', CoreChatTabSummarySchema),
  ...wordsAt('/changes/runtime', CoreChatRuntimeSummarySchema),
];

type Shown = (value: unknown) => unknown;

interface Schema {
  safeParse(value: unknown): { readonly data?: unknown };
}

const shownAs =
  (schema: Schema): Shown =>
  (value) =>
    value === null || typeof value === 'boolean'
      ? value
      : schema.safeParse(value).data;

function onlyFields(
  fields: Readonly<Record<string, Schema | Shown>>,
): (value: unknown) => Record<string, unknown> {
  const known = new Map(
    Object.entries(fields).map(([name, field]) => [
      name,
      typeof field === 'function' ? field : shownAs(field),
    ]),
  );
  return (value) =>
    Object.fromEntries(
      Object.entries(isRecord(value) ? value : {})
        .map(([name, entry]): [string, unknown] => [
          name,
          known.get(name)?.(entry),
        ])
        .filter(([, entry]) => entry !== undefined),
    );
}

const { shape } = CoreChatTabSettingsSchema;
const { chatId, ...initiated } = CoreChatInitiatedChangeSchema.shape;
const { todos, taskTodos } = CoreChatTabSummarySchema.shape;
const { pendingQuestions, answeredQuestions } =
  SHOWN_SCHEMAS['core.chat.snapshot.get'].shape;

const staleSession = shownAs(
  CoreChatTabFactsSchema.shape.staleSession.unwrap().partial(),
);

const TAB_FIELDS = {
  ...CoreChatTabFactsSchema.shape,
  ...CoreChatSavedTabSchema.shape,
  ...CoreChatTabSummarySchema.shape,
  ...shape,
  providerType: shape.providerId,
  codexFastModeEnabled: shape.planMode,
  modelConfig: CoreChatTabSettingsSchema.pick({
    thinkingLevel: true,
    speed: true,
  })
    .extend({
      fastMode: shape.planMode,
      contextWindow: CoreChatSavedTabSchema.shape.codexContextWindow,
    })
    .partial(),
  staleSessionDetected: (value: unknown): unknown =>
    staleSession(
      isRecord(value) && typeof value.droppedMessageText === 'string'
        ? { ...value, droppedMessageLength: value.droppedMessageText.length }
        : value,
    ),
};

export const shownQuestion = onlyFields({
  ...answeredQuestions.unwrap().element.shape,
  ...pendingQuestions.unwrap().element.shape,
});

const runtimeFields = onlyFields(CoreChatRuntimeSummarySchema.shape);

function shownRuntime(runtime: unknown): Record<string, unknown> {
  if (!isRecord(runtime)) return {};
  const { status, activeTurn } = runtime;
  const runs = LIVE_TURN_STATUSES.has(status) && isRecord(activeTurn);
  return runtimeFields({
    ...runtime,
    activeTurnId: runs ? activeTurn.userMessageId : undefined,
  });
}

const SHOWN_CHANGES = new Map<unknown, ReturnType<typeof onlyFields>>([
  ['message.removed', onlyFields({ chatId, messageId: chatId })],
  ['pending_question.removed', onlyFields({ chatId, requestId: chatId })],
  ['pending_question.upserted', onlyFields({ question: shownQuestion })],
  ['runtime.patched', onlyFields({ chatId, runtime: shownRuntime })],
  ['chat.initiated', onlyFields({ ...initiated, chatId })],
  ['tab.removed', onlyFields({ tabId: chatId })],
  [
    'transcript.updated',
    onlyFields({
      chatId,
      transcript: onlyFields({ todos, taskTodos }),
      reset: shape.planMode,
    }),
  ],
  [
    'tab.metadata_patched',
    onlyFields({ tabId: chatId, patch: onlyFields(TAB_FIELDS) }),
  ],
]);

export function shownChange(
  change: unknown,
  chatIds: ReadonlySet<unknown>,
): Record<string, unknown> | undefined {
  if (!isRecord(change)) return undefined;
  const shown = SHOWN_CHANGES.get(change.type)?.(change);
  const question = isRecord(shown?.question) ? shown.question : undefined;
  return chatIds.has(shown?.chatId ?? shown?.tabId ?? question?.chatId)
    ? { ...shown, type: change.type }
    : undefined;
}

const fixedWords = new Map<ShownOperation, RegExp>();

export function fixedWordsOf(operation: ShownOperation): RegExp {
  const known = fixedWords.get(operation);
  if (known) return known;
  const words = [
    SENDER_WORDS,
    ...wordsAt('', SHOWN_SCHEMAS[operation]),
    ...wordsAt('/pendingQuestions', CoreChatPendingQuestionSchema),
    ...wordsAt('/messages/blocks', approvalSafetyDeniedInfoSchema),
    ...wordsAt('/messages/blocks', CoreChatApprovalResolutionInfoSchema),
    ...modelWords('/tabs/items/settings'),
    ...(operation === 'core.chat.events' ? liveWords() : []),
  ];
  const fixed = new RegExp(`^(?:${words.join('|')})$`);
  fixedWords.set(operation, fixed);
  return fixed;
}
