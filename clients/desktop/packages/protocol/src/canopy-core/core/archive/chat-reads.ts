import { z } from 'zod';

import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CoreChatArchivedTabSchema } from '../chat/archive-get';
import { ChatArchiveListResultSchema } from '../chat/archive-lists';
import { inherentOperationErrorSchema } from '../shared';

/*
 * CAN-9912: an archived container's chats, read by the daemon for Electron
 * main's archived-containers chat list and viewer. Main routes a container
 * here only once its chats are native v2 storage; it reads (and so migrates)
 * a legacy container itself, as the archive's only writer. The daemon reads
 * the committed storage lease-free and writes nothing.
 */

const ID = z.string().min(1).max(512);
const TIMESTAMP = z.string().max(64);

const ContainerParamsSchema = z.strictObject({
  workspaceId: ID,
  archiveId: ID,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

/** The chat's newest page as the viewer shows it, without host paths or rows. */
const ArchiveChatTabGetResultSchema = z.strictObject({
  tab: CoreChatArchivedTabSchema,
});

/** An open chat tab or an archived chat of the container. */
const ArchiveChatSummaryEntrySchema = z.strictObject({
  chatId: ID,
  title: z.string(),
  customTitle: z.string().optional(),
  description: z.string().optional(),
  /** A stored provider this list names; any other is left out. */
  providerType:
    ChatArchiveListResultSchema.shape.archives.element.shape.providerType,
  model: z.string().optional(),
  turnCount: z.number().int().nonnegative(),
  archivedAt: TIMESTAMP,
  createdAt: TIMESTAMP,
  /** Epoch ms of the last message, or the creation; the reader derives `restorable`. */
  lastActivityAt: z.number().nonnegative(),
  unread: z.boolean(),
  /** Archived before the container was. */
  archived: z.literal(true).optional(),
});
export type ArchiveChatSummaryEntry = z.output<
  typeof ArchiveChatSummaryEntrySchema
>;

/** Newest `archivedAt` first. */
export const ArchiveChatSummariesListResultSchema = z.strictObject({
  chats: z.array(ArchiveChatSummaryEntrySchema),
});

/** A project, by its workspace id, for its archived and deleted Work Entries. */
const WorkEntryListParamsSchema = z.strictObject({
  workspaceId: ID,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

/** One archived or deleted Work Entry, or an archived legacy chat; path-free. */
const ArchivedWorkEntrySchema = z.strictObject({
  id: ID,
  title: z.string().max(512),
  state: z.enum(['archived', 'deleted']),
  archivedAt: TIMESTAMP,
  expiresAt: TIMESTAMP.optional(),
  legacyChat: z.literal(true).optional(),
});

/**
 * The whole overview in one page: the unexpired Work Entry containers as the
 * manifests list them, then the archived legacy chats newest first.
 */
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

/** Served by the daemon only, for Electron main's archived container chat reads. */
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
        // The stored tab does not fit the portable shape.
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
    // CAN-9912: a cowork project's archived and deleted Work Entries and its
    // archived legacy chats (work-entries:list-archived), read-only.
    'core.archive.workEntry.list': defineCanopyQuery({
      ...BASE,
      params: WorkEntryListParamsSchema,
      result: ArchiveWorkEntryListResultSchema,
      error: inherentOperationErrorSchema([
        'core.archive.workspace.invalid',
        // Not a cowork project this computer lists.
        'core.archive.workEntry.projectNotFound',
        // The cowork home's chats are still legacy files: main reads them.
        'core.archive.workEntry.legacyChats',
        // The overview is larger than one Remote Control frame.
        'core.archive.workEntry.tooLarge',
      ]),
    }),
  });
