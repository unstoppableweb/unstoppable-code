import { z } from 'zod';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import { isSidebarItemGroupId } from '@canopy/protocol/sidebar';
import { parsePluginSelectionsInput } from '@/lib/capabilities/cloud-chat-capabilities';
import type { CreateCloudChatForActorInput } from '@/lib/cloud/cloud-chat-create-for-actor';
import {
  isCoreThinkingLevel,
  type CoreThinkingLevel,
} from '@/lib/cloud/thinking';

export const MAX_CLOUD_CHAT_TITLE_LENGTH = 256;
const MAX_SIDEBAR_ITEM_GROUP_ID_LENGTH = 80;

type CloudChatCreateRequest = Omit<CreateCloudChatForActorInput, 'workspaceId'>;

type CloudChatCreateRequestParseResult =
  | { readonly ok: true; readonly request: CloudChatCreateRequest }
  | { readonly ok: false; readonly error: string };

const looseString = z
  .unknown()
  .transform((value) => (typeof value === 'string' ? value : undefined));

const createRequestSchema = z.object({
  worktreeId: z
    .custom<string>((value) => typeof value === 'string' && isUuid(value), {
      error: 'invalid worktreeId',
    })
    .transform(canonicalizeUuid)
    .optional(),
  sidebarItemGroupId: z
    .custom<string>(
      (value) =>
        isSidebarItemGroupId(value) &&
        value.length <= MAX_SIDEBAR_ITEM_GROUP_ID_LENGTH,
      { error: 'Invalid sidebar group target.' },
    )
    .optional(),
  modelSelectionMode: z
    .literal('AUTO', { error: 'invalid modelSelectionMode' })
    .optional(),
  taskChatExternalId: z
    .string({ error: 'invalid taskChatExternalId' })
    .optional(),
  modelDefinitionId: z
    .string({ error: 'invalid modelDefinitionId' })
    .optional(),
  title: looseString.pipe(
    z
      .string()
      .max(MAX_CLOUD_CHAT_TITLE_LENGTH, { error: 'title too long' })
      .optional(),
  ),
  thinkingLevel: z
    .custom<CoreThinkingLevel>(isCoreThinkingLevel, {
      error: 'invalid thinkingLevel',
    })
    .nullable()
    .optional(),
  fastMode: z.boolean({ error: 'invalid fastMode' }).optional(),
  pluginSelections: z.unknown().transform((value, context) => {
    if (value === undefined) return undefined;
    const parsed = parsePluginSelectionsInput(value);
    if (parsed.ok) return parsed.selections;
    context.addIssue({ code: 'custom', message: parsed.error });
    return z.NEVER;
  }),
  externalId: looseString,
  prompt: looseString,
  clientRequestId: looseString,
});

export function parseCloudChatCreateRequest(
  body: Record<string, unknown>,
): CloudChatCreateRequestParseResult {
  const parsed = createRequestSchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? 'invalid request',
    };
  }
  const { modelSelectionMode, ...request } = parsed.data;
  return {
    ok: true,
    request: {
      ...request,
      ...(modelSelectionMode === 'AUTO'
        ? { modelSelectionMode: 'auto' as const }
        : {}),
    },
  };
}
