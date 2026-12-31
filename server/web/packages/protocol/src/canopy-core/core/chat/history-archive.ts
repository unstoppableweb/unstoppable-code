import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';
import { CoreChatArchivedTabSchema } from './archive-get';

const id = z.string().min(1).max(512);

export const UNREADABLE_ARCHIVED_CHATS_ID = 'unreadable-archived-chats';

export const CoreChatHistoryArchiveGetParamsSchema = z.strictObject({
  projectId: id,
  chatId: id,
});
export type CoreChatHistoryArchiveGetParams = z.output<
  typeof CoreChatHistoryArchiveGetParamsSchema
>;

export const CoreChatHistoryArchiveSnapshotSchema = z.strictObject({
  version: z.literal(1),
  projectId: id,
  chatId: id,
  archivedAt: z.string(),
  tab: CoreChatArchivedTabSchema,
});

export const CoreChatHistoryArchiveTranscriptScopeSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  standaloneHistory: z.literal(true).optional(),
});

export const CoreChatHistoryArchiveGetResultSchema = z.strictObject({
  snapshot: CoreChatHistoryArchiveSnapshotSchema.nullable(),
  transcriptScope: CoreChatHistoryArchiveTranscriptScopeSchema,
  summary: z.string(),
  legacySummaryOnly: z.boolean(),
});
export type CoreChatHistoryArchiveGetResult = z.output<
  typeof CoreChatHistoryArchiveGetResultSchema
>;

export const CoreChatHistoryArchiveGetErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(['core.chat.history.archive.get.invalidState']).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CORE_CHAT_HISTORY_ARCHIVE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.chat.history.archive.get': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: CoreChatHistoryArchiveGetParamsSchema,
      result: CoreChatHistoryArchiveGetResultSchema,
      error: CoreChatHistoryArchiveGetErrorSchema,
    }),
  });
