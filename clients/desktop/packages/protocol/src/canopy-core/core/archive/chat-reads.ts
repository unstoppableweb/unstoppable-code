import { z } from 'zod';

import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CoreChatArchivedTabSchema } from '../chat/archive-get';
import { ChatArchiveListResultSchema } from '../chat/archive-lists';
import { inherentOperationErrorSchema } from '../shared';

const ID = z.string().min(1).max(512);
const TIMESTAMP = z.string().max(64);

const ContainerParamsSchema = z.strictObject({
  workspaceId: ID,
  archiveId: ID,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

const ArchiveChatTabGetResultSchema = z.strictObject({
  tab: CoreChatArchivedTabSchema,
});

const ArchiveChatSummaryEntrySchema = z.strictObject({
  chatId: ID,
  title: z.string(),
  customTitle: z.string().optional(),
  description: z.string().optional(),
  providerType:
    ChatArchiveListResultSchema.shape.archives.element.shape.providerType,
  model: z.string().optional(),
  turnCount: z.number().int().nonnegative(),
  archivedAt: TIMESTAMP,
  createdAt: TIMESTAMP,
  lastActivityAt: z.number().nonnegative(),
  unread: z.boolean(),
  archived: z.literal(true).optional(),
});
export type ArchiveChatSummaryEntry = z.output<
  typeof ArchiveChatSummaryEntrySchema
>;

export const ArchiveChatSummariesListResultSchema = z.strictObject({
  chats: z.array(ArchiveChatSummaryEntrySchema),
});

const WorkEntryListParamsSchema = z.strictObject({
  workspaceId: ID,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

const ArchivedWorkEntrySchema = z.strictObject({
  id: ID,
  title: z.string().max(512),
  state: z.enum(['archived', 'deleted']),
  archivedAt: TIMESTAMP,
  expiresAt: TIMESTAMP.optional(),
  legacyChat: z.literal(true).optional(),
});

export const ArchiveWorkEntryListResultSchema = z.strictObject({
  items: z.array(ArchivedWorkEntrySchema),
  nextOffset: z.null(),
});
export type ArchiveWorkEntryListResult = z.output<
  typeof ArchiveWorkEntryListResultSchema
>;

const BASE = {
  plane: 'core',
  domain: 'archive',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  requiredGrants: ['core.archive.read'],
} as const;

export const CORE_ARCHIVE_CHAT_READ_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.archive.chat.tab.get': defineCanopyQuery({
      ...BASE,
      params: ContainerParamsSchema.extend({ chatId: ID }),
      result: ArchiveChatTabGetResultSchema,
      error: inherentOperationErrorSchema([
        'core.archive.workspace.invalid',
        'core.archive.container.notFound',
        'core.archive.chat.notFound',
        'core.archive.chat.unportable',
      ]),
    }),
    'core.archive.chat.summaries.list': defineCanopyQuery({
      ...BASE,
      params: ContainerParamsSchema,
      result: ArchiveChatSummariesListResultSchema,
      error: inherentOperationErrorSchema([
        'core.archive.workspace.invalid',
        'core.archive.container.notFound',
      ]),
    }),
    'core.archive.workEntry.list': defineCanopyQuery({
      ...BASE,
      params: WorkEntryListParamsSchema,
      result: ArchiveWorkEntryListResultSchema,
      error: inherentOperationErrorSchema([
        'core.archive.workspace.invalid',
        'core.archive.workEntry.projectNotFound',
        'core.archive.workEntry.legacyChats',
        'core.archive.workEntry.tooLarge',
      ]),
    }),
  });
