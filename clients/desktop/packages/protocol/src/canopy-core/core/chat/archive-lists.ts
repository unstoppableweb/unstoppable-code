import { CoreWorkspacePluginSelectionsSchema } from '../workspace/guarded-commands';
import { z } from 'zod';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';

const id = z.string().min(1).max(512);
const provider = z.enum([
  'claude',
  'codex',
  'ollama',
  'cursor',
  'opencode',
  'copilot',
  'antigravity',
]);
export const ChatArchiveListParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
});
export const ChatArchiveListErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.literal('core.chat.notFound').optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});
export const ChatArchiveListResultSchema = z.strictObject({
  archives: z.array(
    z.strictObject({
      chatId: id,
      title: z.string(),
      customTitle: z.string().optional(),
      description: z.string().optional(),
      providerType: provider.optional(),
      model: z.string().optional(),
      turnCount: z.number().int().nonnegative(),
      archivedAt: z.string(),
      createdAt: z.string(),
      restorable: z.boolean(),
      unread: z.boolean(),
    }),
  ),
});

export const ChatHistoryListParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
});
function foldBundleIds(selections: unknown): unknown {
  if (
    typeof selections !== 'object' ||
    selections === null ||
    !('bundleIds' in selections)
  )
    return selections;
  const { bundleIds, ...kept } = selections;
  const collectionIds = 'collectionIds' in kept ? kept.collectionIds : [];
  const ids = [collectionIds, bundleIds].flatMap((value): unknown[] =>
    Array.isArray(value) ? value : [],
  );
  return { ...kept, collectionIds: [...new Set(ids.filter(Boolean))] };
}

export const ChatHistoryMetaSchema = z.object({
  id,
  title: z.string().optional().catch(undefined),
  customTitle: z.string().optional().catch(undefined),
  description: z.string(),
  createdAt: z.string(),
  messageCount: z.number().int().nonnegative().optional().catch(undefined),
  lastMessageAt: z.string().optional().catch(undefined),
  pluginSelections: z
    .preprocess(
      foldBundleIds,
      CoreWorkspacePluginSelectionsSchema.extend({
        bundleIds: z.array(z.string()).optional(),
      }),
    )
    .optional()
    .catch(undefined),
  providerType: provider.optional().catch(undefined),
  archived: z.boolean().optional(),
  archivedAt: z.string().optional().catch(undefined),
  sharedRun: z
    .strictObject({
      externalId: id,
      teamId: id.optional(),
      teamName: z.string().optional(),
      organizationId: id.optional(),
      organizationName: z.string().optional(),
      shareScope: z.enum(['private', 'team', 'organization']),
      sharedAt: z.string(),
      commentRevision: z.number().optional(),
      unreadCommentCount: z.number().optional(),
    })
    .optional(),
});
export const ChatHistoryListResultSchema = z.strictObject({
  chats: z.array(ChatHistoryMetaSchema),
});
