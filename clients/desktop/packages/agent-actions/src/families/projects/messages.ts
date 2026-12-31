import { z } from 'zod';
import { CHAT_THINKING_LEVELS } from '@canopy/protocol/thinking';
import { ISSUE_SNAPSHOT_PROMPT_KIND_SCHEMA } from '@canopy/protocol/issue-trackers';
import { agentExecutionHarnessSchema } from '../../execution-harness';

const idSchema = z.string().min(1).max(512).regex(/\S/);
const modelIdSchema = z.string().trim().min(1).max(512);
const textSchema = z.string().min(1).regex(/\S/);

export const newInlineWatcherSchema = z.strictObject({
  label: z.string().max(160).optional(),
  followUpInstruction: z.string().max(8000).optional(),
  allowDuplicate: z.boolean().optional(),
});

export type NewInlineWatcher = z.output<typeof newInlineWatcherSchema>;

export const MAX_SEND_INLINE_WATCHERS = 10;

const watchersSchema = z
  .array(newInlineWatcherSchema)
  .max(MAX_SEND_INLINE_WATCHERS)
  .optional();

export const projectsSendMessageActionSchema = z.strictObject({
  type: z.literal('projects.send_message'),
  projectId: idSchema,
  taskId: idSchema,
  chatId: idSchema,
  text: textSchema,
  queueForSetup: z.boolean().optional(),
  watchers: watchersSchema,
});
export const botsSendMessageActionSchema = z.strictObject({
  type: z.literal('bots.send_message'),
  botId: idSchema,
  taskId: idSchema,
  chatId: idSchema,
  text: textSchema,
  watchers: watchersSchema,
});

export const projectsSteerQueuedMessageActionSchema = z.strictObject({
  type: z.literal('projects.steer_queued_message'),
  projectId: idSchema,
  taskId: idSchema,
  chatId: idSchema,
  queuedMessageId: idSchema,
});

export const SCHEDULED_ATTACHMENT_PROMPT_KINDS = [
  'in-app-browser-resource',
  'linear-ticket',
] as const;

export const scheduledMessageAttachmentsSchema = z.strictObject({
  fileReferences: z
    .array(
      z.strictObject({
        displayPath: z.string().min(1),
        absolutePath: z.string().min(1),
        repoName: z.string().min(1).optional(),
      }),
    )
    .max(50)
    .optional(),
  attachmentPaths: z.array(z.string().min(1)).max(20).optional(),
  attachmentPromptContexts: z
    .array(
      z.strictObject({
        attachmentPath: z.string().min(1),
        promptKind: z.union([
          z.enum(SCHEDULED_ATTACHMENT_PROMPT_KINDS),
          ISSUE_SNAPSHOT_PROMPT_KIND_SCHEMA,
        ]),
      }),
    )
    .max(20)
    .optional(),
});

export const projectsScheduleMessageActionSchema = z.strictObject({
  type: z.literal('projects.schedule_message'),
  projectId: idSchema,
  taskId: idSchema,
  chatId: idSchema,
  text: textSchema,
  runAt: z.iso.datetime({ offset: true }),
  timezone: z.literal('local').optional(),
  name: z.string().regex(/\S/).max(200).optional(),
  attachments: scheduledMessageAttachmentsSchema.optional(),
  inputMode: z.enum(['typed', 'voice']).optional(),
});

const titleSchema = z.string().max(200);

const branchSchema = z.string().trim().min(1).max(255);

export const projectsCreateTaskActionSchema = z
  .strictObject({
    type: z.literal('projects.create_task'),
    projectId: idSchema,
    title: titleSchema.optional(),
    initialMessage: textSchema.optional(),
    model: modelIdSchema.optional(),
    executionHarness: agentExecutionHarnessSchema.optional(),
    thinkingLevel: z.enum(CHAT_THINKING_LEVELS).optional(),
    watchers: watchersSchema,
    branchName: branchSchema.optional(),
    baseBranch: branchSchema.optional(),
    baseTaskId: idSchema.optional(),
  })
  .refine(
    (action) =>
      action.baseBranch === undefined || action.baseTaskId === undefined,
    { message: 'Use baseBranch or baseTaskId, not both.' },
  )
  .refine(
    (action) =>
      action.watchers === undefined || action.initialMessage !== undefined,
    { message: 'Watchers need an initialMessage to watch.' },
  );
export const projectsCreateTaskChatActionSchema = z
  .strictObject({
    type: z.literal('projects.create_task_chat'),
    projectId: idSchema,
    taskId: idSchema,
    title: titleSchema.optional(),
    initialMessage: textSchema.optional(),
    model: modelIdSchema.optional(),
    executionHarness: agentExecutionHarnessSchema.optional(),
    thinkingLevel: z.enum(CHAT_THINKING_LEVELS).optional(),
    watchers: watchersSchema,
  })
  .refine(
    (action) =>
      action.watchers === undefined || action.initialMessage !== undefined,
    { message: 'Watchers need an initialMessage to watch.' },
  );
export const botsCreateTaskActionSchema = z.strictObject({
  type: z.literal('bots.create_task'),
  botId: idSchema,
  title: titleSchema.optional(),
  initialMessage: textSchema.optional(),
});
export const botsCreateTaskChatActionSchema = z.strictObject({
  type: z.literal('bots.create_task_chat'),
  botId: idSchema,
  taskId: idSchema,
  initialMessage: textSchema,
});

export type ProjectsSendMessageAction = z.output<
  typeof projectsSendMessageActionSchema
>;
export type BotsSendMessageAction = z.output<
  typeof botsSendMessageActionSchema
>;
export type ProjectsSteerQueuedMessageAction = z.output<
  typeof projectsSteerQueuedMessageActionSchema
>;
export type ProjectsScheduleMessageAction = z.output<
  typeof projectsScheduleMessageActionSchema
>;
export type ProjectsCreateTaskAction = z.output<
  typeof projectsCreateTaskActionSchema
>;
export type ProjectsCreateTaskChatAction = z.output<
  typeof projectsCreateTaskChatActionSchema
>;
export type BotsCreateTaskAction = z.output<typeof botsCreateTaskActionSchema>;
export type BotsCreateTaskChatAction = z.output<
  typeof botsCreateTaskChatActionSchema
>;
