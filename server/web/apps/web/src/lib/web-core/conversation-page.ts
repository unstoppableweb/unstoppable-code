import 'server-only';
import {
  CORE_CHAT_CONVERSATION_PAGE_LIMIT_MAX,
  CORE_CHAT_CONVERSATION_PAGE_MAX_BYTES,
  CORE_CHAT_SNAPSHOT_CONVERSATION_MAX_BYTES,
  CORE_CHAT_CONVERSATION_PAGE_QUERY_DEFINITIONS,
  type CanopyJsonValue,
} from '@canopy/protocol/canopy-core';
import {
  CloudConversationCursorError,
  loadOwnedConversation,
} from '@/lib/cloud/cloud-conversation-service';
import { loadConversationSnapshotBody } from '@/lib/cloud/cloud-conversation-snapshot-body';
import type { ChatActivityReads } from '@/lib/cloud/cloud-service';
import { conversationRouteError } from '@/lib/cloud/conversation-route-error';
import { chatInScope, translated } from '@/lib/web-core/chat';
import {
  defineWebCoreOperation,
  refuse,
  unservedScope,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';

const NEVER = { kind: 'never' } as const;

const bytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), 'utf8');

function sessionsOf(body: unknown): number {
  const messages =
    typeof body === 'object' && body !== null
      ? Reflect.get(body, 'messages')
      : undefined;
  if (!Array.isArray(messages)) return 0;
  return new Set(
    messages.map((message: unknown) =>
      typeof message === 'object' && message !== null
        ? (Reflect.get(message, 'historySegment') ?? 0)
        : 0,
    ),
  ).size;
}

function within(body: unknown, max: number): CanopyJsonValue | null {
  if (bytes(body) > max) return null;
  const page: CanopyJsonValue = JSON.parse(JSON.stringify(body));
  return page;
}

const conversationPage = defineWebCoreOperation(
  'core.chat.conversation.page',
  CORE_CHAT_CONVERSATION_PAGE_QUERY_DEFINITIONS['core.chat.conversation.page'],
  async ({ session, params }) => {
    const unserved = unservedScope(session, params.scope, [
      'workspaceId',
      'worktreeId',
    ]);
    if (unserved) throw unserved;
    const access = await chatInScope(
      session,
      params.scope,
      params.chatId,
      'VIEW',
    );
    if (access.chat.protocolVersion !== 2)
      throw refuse(
        'failed_precondition',
        'A v1 chat has no paged conversation.',
        {
          details: { reason: 'conversation_v1' },
        },
      );
    const { cursor } = params;
    const activityReads: ChatActivityReads = new Map();
    const read = (limit: number): Promise<unknown> =>
      (cursor === undefined
        ? loadConversationSnapshotBody(access, { limit, activityReads }).then(
            ({ body }) => body,
          )
        : loadOwnedConversation(access.chat, { cursor, limit }, activityReads)
      ).catch((error: unknown) => {
        if (error instanceof CloudConversationCursorError)
          throw refuse('invalid_argument', 'The cursor is not this chat’s.', {
            details: { field: 'cursor' },
          });
        return translated(error, false, conversationRouteError);
      });
    for (
      let limit = params.limit ?? CORE_CHAT_CONVERSATION_PAGE_LIMIT_MAX;
      ;
      limit = Math.ceil(limit / 2)
    ) {
      const body = await read(limit);
      const tools =
        typeof body === 'object' && body !== null
          ? Reflect.get(body, 'toolActivity')
          : undefined;
      const toolsFit =
        bytes(tools ?? null) <= CORE_CHAT_SNAPSHOT_CONVERSATION_MAX_BYTES;
      const messages =
        typeof body === 'object' && body !== null
          ? Reflect.get(body, 'messages')
          : undefined;
      const alone =
        limit === 1 && Array.isArray(messages) && messages.length === 1;
      const page = toolsFit
        ? within(
            body,
            alone
              ? CORE_CHAT_CONVERSATION_PAGE_MAX_BYTES
              : CORE_CHAT_SNAPSHOT_CONVERSATION_MAX_BYTES,
          )
        : null;
      const tooLarge = () =>
        refuse('resource_exhausted', 'This page is too large to read here.', {
          code: 'core.chat.conversation.page.tooLarge',
          retry: NEVER,
        });
      if (page !== null) {
        const result = { page, limit };
        if (
          !CORE_CHAT_CONVERSATION_PAGE_QUERY_DEFINITIONS[
            'core.chat.conversation.page'
          ].result.safeParse(result).success
        )
          throw tooLarge();
        return result;
      }
      if (limit === 1 || (!toolsFit && sessionsOf(body) <= 1)) throw tooLarge();
    }
  },
);

export const WEB_CORE_CONVERSATION_PAGE_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'core.chat.conversation.page': conversationPage,
};
