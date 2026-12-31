import {
  SharedByMeChatsListResultSchema,
  SharedWithMeChatsListResultSchema,
  type SharedByMeChat,
  type SharedByMeChatsListResult,
  type SharedWithMeChat,
  type SharedWithMeChatsListResult,
} from '@canopy/protocol/canopy-core';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { webCoreRequest } from '@/components/chat/web-core-requests';

const SHARED_WITH_ME = 'core.sharing.chats.sharedWithMe.list';
const SHARED_BY_ME = 'core.sharing.chats.sharedByMe.list';
const LIST_TIMEOUT_MS = 10_000;

export function parseSharedWithMeChats(
  value: unknown,
): SharedWithMeChatsListResult | null {
  return SharedWithMeChatsListResultSchema.safeParse(value).data ?? null;
}

export function parseSharedByMeChats(
  value: unknown,
): SharedByMeChatsListResult | null {
  return SharedByMeChatsListResultSchema.safeParse(value).data ?? null;
}

async function allChats<T>(
  connection: WebCoreConnection,
  method: string,
  parse: (value: unknown) => { chats: T[]; nextCursor: string | null } | null,
  organizationId: string,
): Promise<T[]> {
  const chats: T[] = [];
  let cursor: string | null = null;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), LIST_TIMEOUT_MS);
  try {
    do {
      const page = parse(
        await webCoreRequest(
          connection,
          method,
          { organizationId, limit: 50, ...(cursor === null ? {} : { cursor }) },
          undefined,
          deadline.signal,
        ),
      );
      if (page === null) throw new Error(`${method} answered no chat list.`);
      chats.push(...page.chats);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return chats;
  } finally {
    clearTimeout(timer);
  }
}

export function sharedChatsWebCore(
  connection: WebCoreConnection,
): WebCoreConnection | null {
  return connection.serves?.(SHARED_WITH_ME) === true &&
    connection.serves(SHARED_BY_ME)
    ? connection
    : null;
}

export function sharedWithMeOverWebCore(
  connection: WebCoreConnection,
  organizationId: string,
): Promise<SharedWithMeChat[]> {
  return allChats(
    connection,
    SHARED_WITH_ME,
    parseSharedWithMeChats,
    organizationId,
  );
}

export function sharedByMeOverWebCore(
  connection: WebCoreConnection,
  organizationId: string,
): Promise<SharedByMeChat[]> {
  return allChats(
    connection,
    SHARED_BY_ME,
    parseSharedByMeChats,
    organizationId,
  );
}
