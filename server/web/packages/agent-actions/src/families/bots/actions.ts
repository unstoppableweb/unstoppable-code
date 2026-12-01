import { z } from 'zod';
import {
  BOT_PLACEMENT_MAX_PINS,
  BotDescriptionSchema,
  BotGlyphSchema,
  BotNameSchema,
} from '@canopy/protocol/canopy-core';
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

/** The discovery and read subset of {@link BOT_ACTION_TYPES}. */
export const BOT_READ_TYPES = [
  'bots.list',
  'bots.get',
  'bots.list_tasks',
  'bots.list_task_chats',
  'bots.get_last_user_message',
  'bots.get_last_agent_response',
  'bots.read_history',
] as const;
/** The write subset of {@link BOT_ACTION_TYPES}. */
export const BOT_WRITE_TYPES = [
  'bots.send_message',
  'bots.create_task',
  'bots.create_task_chat',
] as const;
/**
 * Proposals: a Bot change the person accepts or declines later. Proposing
 * changes no Bot.
 */
export const BOT_PROPOSE_TYPES = ['bots.propose'] as const;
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
] as const;

export type BotActionType = (typeof BOT_ACTION_TYPES)[number];

/** Public bot ID. The internal `app-advisor` workspace ID is not a bot ID. */
export { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';

// Bot IDs share the public opaque-ID validation of project discovery.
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

// Bot tasks are App Advisor Work Entries: no code branch filter.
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

/**
 * A proposed new Bot: only the fields a person sets in New Bot today. No
 * approval mode, delegation, schedules or other security-bearing settings.
 */
export const botProposalDraftSchema = z.strictObject({
  name: BotNameSchema,
  description: BotDescriptionSchema.nullable().optional(),
  glyph: BotGlyphSchema.optional(),
  pins: proposalProjectIdsSchema.optional(),
  showInSidebar: z.boolean().optional(),
  pinnedToTop: z.boolean().optional(),
});

/** Pins a proposal adds or removes; pins it does not name stay as they are. */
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

/** A proposed change to an existing Bot: at least one field. */
export const botProposalPatchSchema = z
  .strictObject({
    name: BotNameSchema.optional(),
    description: BotDescriptionSchema.nullable().optional(),
    glyph: BotGlyphSchema.optional(),
    pins: botProposalPinChangeSchema.optional(),
    showInSidebar: z.boolean().optional(),
    pinnedToTop: z.boolean().optional(),
  })
  .refine(
    (patch) => Object.values(patch).some((value) => value !== undefined),
    'A Bot patch names at least one field.',
  );

export const botsProposeActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    type: z.literal('bots.propose'),
    kind: z.literal('create'),
    draft: botProposalDraftSchema,
  }),
  z.strictObject({
    type: z.literal('bots.propose'),
    kind: z.literal('update'),
    botId: botIdSchema,
    expectedRevision: z.number().int().nonnegative(),
    patch: botProposalPatchSchema,
  }),
]);

/** The discovery and read actions: the bot service's own vocabulary. */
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
export type BotsProposeAction = z.output<typeof botsProposeActionSchema>;
export type BotReadAction = z.output<typeof botReadActionSchema>;
export type BotWriteAction = z.output<typeof botWriteActionSchema>;
export type BotAction = z.output<typeof botActionSchema>;
