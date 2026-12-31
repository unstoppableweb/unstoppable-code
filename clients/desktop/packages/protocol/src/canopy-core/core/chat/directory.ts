import { z } from 'zod';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
  CanopyWorkspaceScopeSchema,
} from '../shared';

const id = z.string().min(1).max(512);

export const CoreChatDirectoryListParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.extend({ workspaceId: id, worktreeId: id }),
});
export type CoreChatDirectoryListParams = z.output<
  typeof CoreChatDirectoryListParamsSchema
>;

export const CoreChatDirectoryEntrySchema = z.strictObject({
  chatId: id,
  title: z.string(),
  customTitle: z.string().optional(),
  description: z.string().optional(),
  createdAt: z.string().nullable(),
  lastActivityAt: z.iso.datetime({ offset: true }).optional(),
});
export type CoreChatDirectoryEntry = z.output<
  typeof CoreChatDirectoryEntrySchema
>;

export const CoreChatDirectoryListResultSchema = z.strictObject({
  live: z.array(CoreChatDirectoryEntrySchema),
  archivedChatIds: z.array(id),
});
export type CoreChatDirectoryListResult = z.output<
  typeof CoreChatDirectoryListResultSchema
>;

export const CoreChatDirectoryListErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z.enum(['core.chat.directory.list.unavailable']).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  },
);
