// ---------------------------------------------------------------------------
// A v2 cloud chat's conversation, paged (CAN-6924): `core.chat.conversation.page`.
//
// The bodies the removed `GET /api/cloud/chats/:chatId/conversation` answered,
// now served only here: the snapshot without a cursor, an older history page
// with one. A page over the
// snapshot's 4 MiB cap is read again at half the limit until it fits, so a
// chat too large for `core.chat.snapshot.get`'s conversation still opens over
// the connection. A single message over the cap is served alone up to the
// page ceiling; one over that is refused as tooLarge, which the client shows
// as such. Tool activity must fit the cap at every limit (only a single
// message may pass it); it is read once per session and kept across the
// smaller reads, which can drop an earlier session's. Over the cap on a page
// of one session's messages, it is refused at once. Scoped as the snapshot
// is: any viewer of the chat, a shared chat's recipient in its owner's task
// scope among them.
// ---------------------------------------------------------------------------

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

/** How many sessions the page's messages come from (`historySegment`). */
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

/** The page as JSON when it is at most `max` bytes of UTF-8, else null. */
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
        // A cursor naming a session outside this chat's chain (REG-3022 C3).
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
      // Only a single message may take the page past the cap; tool activity
      // never does. A smaller window can still drop an earlier session's.
      const tools =
        typeof body === 'object' && body !== null
          ? Reflect.get(body, 'toolActivity')
          : undefined;
      const toolsFit =
        bytes(tools ?? null) <= CORE_CHAT_SNAPSHOT_CONVERSATION_MAX_BYTES;
      // The ceiling is for one message served alone: Core can add open rows
      // beside a one-message window, and such a page keeps the cap.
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
        // tooLarge covers a page that fits the bytes but not the schema
        // (nested too deep) too.
        if (
          !CORE_CHAT_CONVERSATION_PAGE_QUERY_DEFINITIONS[
            'core.chat.conversation.page'
          ].result.safeParse(result).success
        )
          throw tooLarge();
        return result;
      }
      // A smaller window drops only an earlier session's tools: a page of
      // one session's messages cannot shrink them.
      if (limit === 1 || (!toolsFit && sessionsOf(body) <= 1)) throw tooLarge();
    }
  },
);

export const WEB_CORE_CONVERSATION_PAGE_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  // The chat reads' surface, which the connection route's flag covers.
  'core.chat.conversation.page': conversationPage,
};
