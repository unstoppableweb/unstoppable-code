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

/**
 * `core.chat.history.archive.get` (CAN-9199 S37): one archived chat of a
 * standalone (cowork) chat project, as the desktop
 * `standalone-chat:read-archive` channel reads it. Separate from
 * `core.chat.archive.get`, which reads a worktree chat scope's archive.
 */
export const CoreChatHistoryArchiveGetParamsSchema = z.strictObject({
  projectId: id,
  chatId: id,
});
export type CoreChatHistoryArchiveGetParams = z.output<
  typeof CoreChatHistoryArchiveGetParamsSchema
>;

/** A legacy standalone archive snapshot (`conversation.json`, version 1). */
export const CoreChatHistoryArchiveSnapshotSchema = z.strictObject({
  version: z.literal(1),
  projectId: id,
  chatId: id,
  archivedAt: z.string(),
  // The same closed, portable tab core.chat.archive.get returns (S39):
  // hidden and MCP recovery rows, turn and continuation files, file mention,
  // attachment, image and compaction paths, provider sessions and fallback
  // ids, host-only tab fields and a file tab's description never cross.
  tab: CoreChatArchivedTabSchema,
});

/**
 * The chat scope that pages this archive's transcript. `standaloneHistory`
 * marks a legacy `chat-history/{chatId}` store; without it the scope is the
 * unified cowork archive.
 */
export const CoreChatHistoryArchiveTranscriptScopeSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  standaloneHistory: z.literal(true).optional(),
});

/** Mirrors desktop `StandaloneArchiveReadResponse`. */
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

/**
 * Spec-first (CAN-9199 S37): no runtime composes this registry yet, so no
 * binding serves the query. The daemon chat host composes it with its
 * handler once the agent-host flip, the store.migrate ruling and the
 * `chat_history_legacy` ownership row land. Until then the desktop
 * `standalone-chat:read-archive` channel reads in process.
 */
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
