import { z } from 'zod';
import {
  CoreChatHostAttachmentPathSchema,
  CoreChatHostAttachmentPromptContextSchema,
  CoreChatHostFileReferenceSchema,
} from './commands-messaging';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';
import { canopyJsonValueSchemaWithin } from '../../errors';

const id = z.string().min(1).max(512);

export const CoreChatQueueSnapshotGetParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
  runningTurnsOnly: z.literal(true).optional(),
  entry: z
    .strictObject({
      chatId: id,
      entryId: id.optional(),
      messageId: id.optional(),
      textOffset: z.number().int().nonnegative().optional(),
    })
    .refine(
      (entry) =>
        (entry.entryId === undefined) !== (entry.messageId === undefined),
      { message: 'Name the row by entryId or by messageId.' },
    )
    .optional(),
  launchingTurns: z.literal(true).optional(),
  backgroundWork: z.literal(true).optional(),
  keptWork: z.literal(true).optional(),
  answering: z.literal(true).optional(),
});
export type CoreChatQueueSnapshotGetParams = z.output<
  typeof CoreChatQueueSnapshotGetParamsSchema
>;

export const CORE_CHAT_QUEUE_ENTRY_FILE_KINDS = [
  'fileReference',
  'attachmentPath',
  'attachmentPromptContext',
] as const;

const fileId = z.string().min(1).max(128);

export const CoreChatQueueEntryFileSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    fileId,
    kind: z.literal('fileReference'),
    entry: CoreChatHostFileReferenceSchema,
  }),
  z.strictObject({
    fileId,
    kind: z.literal('attachmentPath'),
    entry: CoreChatHostAttachmentPathSchema,
  }),
  z.strictObject({
    fileId,
    kind: z.literal('attachmentPromptContext'),
    entry: CoreChatHostAttachmentPromptContextSchema,
  }),
]);
export type CoreChatQueueEntryFile = z.output<
  typeof CoreChatQueueEntryFileSchema
>;

const HostFileListValueSchema = canopyJsonValueSchemaWithin(2 * 1024 * 1024);

export const CoreChatQueueSnapshotSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  queue: z.array(
    z
      .object({
        id,
        text: z.string(),
        enqueuedAtMs: z.number(),
        hasAttachments: z.literal(true).optional(),
        textOffset: z.number().int().nonnegative().optional(),
        textLength: z.number().int().nonnegative().optional(),
        files: z.array(CoreChatQueueEntryFileSchema).optional(),
        filesWithheld: z.literal(true).optional(),
        fileReferences: z.array(HostFileListValueSchema).optional(),
        attachmentPaths: z.array(HostFileListValueSchema).optional(),
        attachmentPromptContexts: z.array(HostFileListValueSchema).optional(),
      })
      .catchall(CanopyJsonValueSchema),
  ),
  waitingDelegationIds: z.array(id).optional(),
  restartHeldByBackgroundWork: z.literal(true).optional(),
});
export type CoreChatQueueSnapshot = z.output<
  typeof CoreChatQueueSnapshotSchema
>;

const CoreChatQueueRunningTurnSchema = z.strictObject({
  chatId: id,
  userMessageId: id,
  automation: z.literal(true).optional(),
});

const CoreChatQueueKeptWorkSchema = z.strictObject({
  chatId: id,
  answering: z.literal(true).optional(),
});
export type CoreChatQueueKeptWork = z.output<
  typeof CoreChatQueueKeptWorkSchema
>;

const CoreChatQueueBackgroundWorkSchema = z.strictObject({
  chatId: id,
  liveTaskCount: z.number().int().nonnegative(),
  unknown: z.literal(true).optional(),
});

export const CoreChatQueueSnapshotGetResultSchema = z.strictObject({
  snapshots: z.array(CoreChatQueueSnapshotSchema),
  runningTurns: z.array(CoreChatQueueRunningTurnSchema).optional(),
  launchingTurns: z.array(z.strictObject({ chatId: id.optional() })).optional(),
  unreadChatIds: z.array(id).min(1).optional(),
  backgroundWork: z.array(CoreChatQueueBackgroundWorkSchema).optional(),
  keptWork: z.array(CoreChatQueueKeptWorkSchema).optional(),
});
export type CoreChatQueueSnapshotGetResult = z.output<
  typeof CoreChatQueueSnapshotGetResultSchema
>;

export const CORE_CHAT_QUEUE_ENTRY_TEXT_CHUNK = 128 * 1024;

export const CORE_CHAT_QUEUE_SNAPSHOT_UNAVAILABLE =
  'core.chat.queue.snapshot.unavailable';

export const CoreChatQueueSnapshotGetErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum([CORE_CHAT_QUEUE_SNAPSHOT_UNAVAILABLE]).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });
