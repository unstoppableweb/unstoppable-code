import { z } from 'zod';
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_PLACEMENT_MAX_PINS,
  BOT_THEME_COLORS,
  BotDescriptionSchema,
  BotAgentGlyphSchema,
  BOT_DECISION_LIMITS,
  BotBrowserProfileChoiceSchema,
  BotDecisionContentSchema,
  BotDecisionIdSchema,
  BotDecisionPatchSchema,
  BotNameSchema,
} from '@canopy/protocol/canopy-core';
import {
  BOT_ICON_NAMES,
  BOT_PORTRAIT_NAMES,
  isWritableBotGlyph,
} from '@canopy/protocol/bot-glyph';
import {
  projectsGetLastAgentResponseActionSchema,
  projectsGetLastUserMessageActionSchema,
  projectsListActionSchema,
  projectsListTaskChatsActionSchema,
  projectsListTasksActionSchema,
  projectsReadHistoryActionSchema,
} from '../projects/actions';
import {
  botsCreateTaskActionSchema,
  botsCreateTaskChatActionSchema,
  botsSendMessageActionSchema,
} from '../projects/messages';

export const BOT_READ_TYPES = [
  'bots.list',
  'bots.get',
  'bots.list_tasks',
  'bots.list_task_chats',
  'bots.get_last_user_message',
  'bots.get_last_agent_response',
  'bots.read_history',
] as const;
export const BOT_MONITOR_TYPES = [
  'bots.monitor.list',
  'bots.monitor.start',
  'bots.monitor.stop',
] as const;
export const BOT_DECISION_TYPES = [
  'bots.decision.list',
  'bots.decision.open',
  'bots.decision.update',
  'bots.decision.withdraw',
  'bots.decision.replace',
] as const;
export const BOT_ACTION_TYPES = [
  'bots.list',
  'bots.get',
  'bots.list_tasks',
  'bots.list_task_chats',
  'bots.get_last_user_message',
  'bots.get_last_agent_response',
  'bots.read_history',
  'bots.send_message',
  'bots.create_task',
  'bots.create_task_chat',
  'bots.propose',
  'bots.monitor.list',
  'bots.monitor.start',
  'bots.monitor.stop',
  'bots.decision.list',
  'bots.decision.open',
  'bots.decision.update',
  'bots.decision.withdraw',
  'bots.decision.replace',
] as const;

export type BotActionType = (typeof BOT_ACTION_TYPES)[number];
export type BotDecisionType = (typeof BOT_DECISION_TYPES)[number];

export { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';

const botIdSchema = projectsListTaskChatsActionSchema.shape.projectId;
const uniqueValues = <T>(values: T[]): boolean =>
  new Set(values).size === values.length;

export const botsListActionSchema = z.strictObject({
  type: z.literal('bots.list'),
  pageSize: projectsListActionSchema.shape.pageSize,
  cursor: projectsListActionSchema.shape.cursor,
  query: projectsListActionSchema.shape.query,
  name: projectsListActionSchema.shape.name,
  botIds: z
    .array(botIdSchema)
    .min(1)
    .refine(uniqueValues, 'Filter values must be unique')
    .optional(),
  availability: z
    .array(z.enum(['available', 'unavailable']))
    .min(1)
    .refine(uniqueValues, 'Filter values must be unique')
    .optional(),
  pinnedToProjectId:
    projectsListTaskChatsActionSchema.shape.projectId.optional(),
  sort: z.enum(['name']).default('name'),
  order: z.enum(['asc', 'desc']).default('asc'),
});

export const botsGetActionSchema = z.strictObject({
  type: z.literal('bots.get'),
  botId: botIdSchema,
});

export const botsListTasksActionSchema = projectsListTasksActionSchema
  .omit({ type: true, projectId: true, branchName: true })
  .extend({ type: z.literal('bots.list_tasks'), botId: botIdSchema });

export const botsListTaskChatsActionSchema = projectsListTaskChatsActionSchema
  .omit({ type: true, projectId: true })
  .extend({ type: z.literal('bots.list_task_chats'), botId: botIdSchema });

export const botsGetLastUserMessageActionSchema =
  projectsGetLastUserMessageActionSchema
    .omit({ type: true, projectId: true })
    .extend({
      type: z.literal('bots.get_last_user_message'),
      botId: botIdSchema,
    });

export const botsGetLastAgentResponseActionSchema =
  projectsGetLastAgentResponseActionSchema
    .omit({ type: true, projectId: true })
    .extend({
      type: z.literal('bots.get_last_agent_response'),
      botId: botIdSchema,
    });

export const botsReadHistoryActionSchema = projectsReadHistoryActionSchema
  .omit({ type: true, projectId: true })
  .extend({ type: z.literal('bots.read_history'), botId: botIdSchema });

const proposalProjectIdsSchema = z
  .array(projectsListTaskChatsActionSchema.shape.projectId)
  .max(BOT_PLACEMENT_MAX_PINS)
  .refine(uniqueValues, 'Project IDs must be unique');

export { BOT_INSTRUCTIONS_MAX_LENGTH };

export const BOT_PROPOSAL_BRIEF_MAX_LENGTH = 20_000;

const instructionsTextSchema = z
  .string()
  .max(BOT_INSTRUCTIONS_MAX_LENGTH)
  .refine((text) => text.trim().length > 0, 'Text must not be blank.');

export const botProposalDraftSchema = z.strictObject({
  name: BotNameSchema,
  description: BotDescriptionSchema.nullable().optional(),
  glyph: BotAgentGlyphSchema.optional(),
  pins: proposalProjectIdsSchema.optional(),
  showInSidebar: z.boolean().optional(),
  pinnedToTop: z.boolean().optional(),
  instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
  brief: z
    .string()
    .max(BOT_PROPOSAL_BRIEF_MAX_LENGTH)
    .refine((text) => text.trim().length > 0, 'Text must not be blank.')
    .optional(),
});

export const botInstructionsEditSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('append'), text: instructionsTextSchema }),
  z.strictObject({
    op: z.literal('replace'),
    find: instructionsTextSchema,
    replaceWith: instructionsTextSchema,
  }),
  z.strictObject({ op: z.literal('remove'), find: instructionsTextSchema }),
]);

export const botInstructionsChangeIdSchema = z
  .string()
  .regex(
    /^bot_instructions_change_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );

const botProposalPinChangeSchema = z
  .strictObject({
    add: proposalProjectIdsSchema.optional(),
    remove: proposalProjectIdsSchema.optional(),
  })
  .refine(
    (change) => (change.add?.length ?? 0) + (change.remove?.length ?? 0) > 0,
    'A pin change adds or removes at least one project.',
  )
  .refine(
    (change) =>
      !(change.add ?? []).some((projectId) =>
        (change.remove ?? []).includes(projectId),
      ),
    'A project is either added or removed, not both.',
  );

const patchFieldsSchema = z.strictObject({
  name: BotNameSchema.optional(),
  description: BotDescriptionSchema.nullable().optional(),
  glyph: BotAgentGlyphSchema.optional(),
  pins: botProposalPinChangeSchema.optional(),
  showInSidebar: z.boolean().optional(),
  pinnedToTop: z.boolean().optional(),
});
const patchHasField = (patch: object): boolean =>
  Object.values(patch).some((value) => value !== undefined);
const PATCH_IS_EMPTY = 'A Bot patch names at least one field.';

export const botProposalPatchSchema = patchFieldsSchema.refine(
  patchHasField,
  PATCH_IS_EMPTY,
);

export const BOT_WAKE_CHECK_MAX_LENGTH = 20_000;

export const botWakeCheckCommandSchema = z
  .string()
  .max(BOT_WAKE_CHECK_MAX_LENGTH)
  .refine(
    (command) => command.trim() !== '',
    'A wake check is a command; use null to remove one.',
  );

export const botWakeCheckAutomationIdSchema = z.string().min(1).max(200);

export const BOT_GLYPH_FORMAT = {
  glyph:
    'glyph must be { kind: icon, name, color }, { kind: emoji, emoji, color } or { kind: default }, with no other fields.',
  name: `glyph.name must be an icon or portrait name, such as ${BOT_ICON_NAMES.slice(0, 3).join(', ')}. SearchActions for bots.propose lists them all in its notes.`,
  emoji: 'glyph.emoji must be a single emoji, such as \u{1F680}.',
  color: `glyph.color must be { kind: theme, key } with key one of ${BOT_THEME_COLORS.join(', ')}, or { kind: custom, hex } with hex as # and six lowercase hex digits, such as #3366cc.`,
} as const;
const colorError = { error: BOT_GLYPH_FORMAT.color };
const glyphError = { error: BOT_GLYPH_FORMAT.glyph };

const newGlyphColorSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject(
      {
        kind: z.literal('theme'),
        key: z.enum(BOT_THEME_COLORS, colorError),
      },
      colorError,
    ),
    z.strictObject(
      {
        kind: z.literal('custom'),
        hex: z.string(colorError).regex(/^#[0-9a-f]{6}$/, colorError),
      },
      colorError,
    ),
  ],
  colorError,
);

const newGlyphSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({ kind: z.literal('default') }, glyphError),
    z.strictObject(
      {
        kind: z.literal('icon'),
        name: z.enum([...BOT_ICON_NAMES, ...BOT_PORTRAIT_NAMES], {
          error: BOT_GLYPH_FORMAT.name,
        }),
        color: newGlyphColorSchema,
      },
      glyphError,
    ),
    z.strictObject(
      {
        kind: z.literal('emoji'),
        emoji: z.string({ error: BOT_GLYPH_FORMAT.emoji }).refine(
          (emoji) =>
            isWritableBotGlyph({
              kind: 'emoji',
              emoji,
              color: { kind: 'theme', key: 'neutral' },
            }),
          { error: BOT_GLYPH_FORMAT.emoji },
        ),
        color: newGlyphColorSchema,
      },
      glyphError,
    ),
  ],
  glyphError,
);

const newPatchSchema = patchFieldsSchema
  .extend({ glyph: newGlyphSchema.optional() })
  .refine(patchHasField, PATCH_IS_EMPTY);

export const botsProposeActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    type: z.literal('bots.propose'),
    kind: z.literal('create'),
    draft: botProposalDraftSchema.extend({ glyph: newGlyphSchema.optional() }),
  }),
  z.strictObject({
    type: z.literal('bots.propose'),
    kind: z.literal('update'),
    botId: botIdSchema,
    expectedRevision: z.number().int().nonnegative(),
    patch: newPatchSchema,
  }),
  z.strictObject({
    type: z.literal('bots.propose'),
    kind: z.literal('instructions'),
    botId: botIdSchema,
    edit: botInstructionsEditSchema,
  }),
  z.strictObject({
    type: z.literal('bots.propose'),
    kind: z.literal('undo_instructions'),
    botId: botIdSchema,
    changeId: botInstructionsChangeIdSchema,
  }),
  z.strictObject({
    type: z.literal('bots.propose'),
    kind: z.literal('wake_check'),
    automationId: botWakeCheckAutomationIdSchema,
    ifCommand: botWakeCheckCommandSchema.nullable(),
  }),
  z.strictObject({
    type: z.literal('bots.propose'),
    kind: z.literal('browser_profile'),
    botId: botIdSchema,
    browserProfile: BotBrowserProfileChoiceSchema,
  }),
]);

export const botsMonitorListActionSchema = z.strictObject({
  type: z.literal('bots.monitor.list'),
});
const monitorTarget = {
  projectId: botIdSchema,
  taskId: botIdSchema,
};
export const botsMonitorStartActionSchema = z.strictObject({
  type: z.literal('bots.monitor.start'),
  ...monitorTarget,
});
export const botsMonitorStopActionSchema = z.strictObject({
  type: z.literal('bots.monitor.stop'),
  ...monitorTarget,
});
export const botMonitorActionSchema = z.discriminatedUnion('type', [
  botsMonitorListActionSchema,
  botsMonitorStartActionSchema,
  botsMonitorStopActionSchema,
]);

export const botsDecisionListActionSchema = z.strictObject({
  type: z.literal('bots.decision.list'),
  status: z.enum(['open', 'closed', 'all']).default('open'),
});
export const botsDecisionOpenActionSchema = z.strictObject({
  type: z.literal('bots.decision.open'),
  decision: BotDecisionContentSchema,
});
export const botsDecisionUpdateActionSchema = z.strictObject({
  type: z.literal('bots.decision.update'),
  decisionId: BotDecisionIdSchema,
  expectedRevision: z.int().min(1).optional(),
  patch: BotDecisionPatchSchema,
});
export const botsDecisionWithdrawActionSchema = z.strictObject({
  type: z.literal('bots.decision.withdraw'),
  decisionId: BotDecisionIdSchema,
  reason: z
    .string()
    .trim()
    .min(1)
    .max(BOT_DECISION_LIMITS.withdrawReasonChars)
    .optional(),
});
export const botsDecisionReplaceActionSchema = z.strictObject({
  type: z.literal('bots.decision.replace'),
  decisionId: BotDecisionIdSchema,
  decision: BotDecisionContentSchema,
});
export const botDecisionActionSchema = z.discriminatedUnion('type', [
  botsDecisionListActionSchema,
  botsDecisionOpenActionSchema,
  botsDecisionUpdateActionSchema,
  botsDecisionWithdrawActionSchema,
  botsDecisionReplaceActionSchema,
]);

export const botReadActionSchema = z.discriminatedUnion('type', [
  botsListActionSchema,
  botsGetActionSchema,
  botsListTasksActionSchema,
  botsListTaskChatsActionSchema,
  botsGetLastUserMessageActionSchema,
  botsGetLastAgentResponseActionSchema,
  botsReadHistoryActionSchema,
]);
export const botWriteActionSchema = z.discriminatedUnion('type', [
  botsSendMessageActionSchema,
  botsCreateTaskActionSchema,
  botsCreateTaskChatActionSchema,
]);
export const botActionSchema = z.discriminatedUnion('type', [
  ...botReadActionSchema.options,
  ...botWriteActionSchema.options,
  botsProposeActionSchema,
  ...botMonitorActionSchema.options,
  ...botDecisionActionSchema.options,
]);

export type BotsListAction = z.output<typeof botsListActionSchema>;
export type BotsGetAction = z.output<typeof botsGetActionSchema>;
export type BotsListTasksAction = z.output<typeof botsListTasksActionSchema>;
export type BotsListTaskChatsAction = z.output<
  typeof botsListTaskChatsActionSchema
>;
export type BotsGetLastUserMessageAction = z.output<
  typeof botsGetLastUserMessageActionSchema
>;
export type BotsGetLastAgentResponseAction = z.output<
  typeof botsGetLastAgentResponseActionSchema
>;
export type BotsReadHistoryAction = z.output<
  typeof botsReadHistoryActionSchema
>;
export type BotProposalDraft = z.output<typeof botProposalDraftSchema>;
export type BotProposalPatch = z.output<typeof botProposalPatchSchema>;
export type BotInstructionsEdit = z.output<typeof botInstructionsEditSchema>;
export type BotsProposeAction = z.output<typeof botsProposeActionSchema>;
export type BotMonitorAction = z.output<typeof botMonitorActionSchema>;
export type BotDecisionAction = z.output<typeof botDecisionActionSchema>;
export type BotReadAction = z.output<typeof botReadActionSchema>;
export type BotWriteAction = z.output<typeof botWriteActionSchema>;
export type BotAction = z.output<typeof botActionSchema>;
