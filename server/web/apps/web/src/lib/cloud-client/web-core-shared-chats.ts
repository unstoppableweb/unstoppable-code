// ---------------------------------------------------------------------------
// The shared cloud chat lists over the web core (CAN-6046).
//
// With `canopy-web-core-client` on, /chat reads the chats shared with and by
// the caller through `core.sharing.chats.*` instead of the shared-container
// routes and their per-chat session, member and recipient lookups. Like the
// other cloud-client stores, it calls the connection itself.
// ---------------------------------------------------------------------------

import {
  SharedByMeChatsListResultSchema,
  SharedWithMeChatsListResultSchema,
  type SharedByMeChat,
  type SharedWithMeChat,
} from '@canopy/protocol/canopy-core';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { webCoreRequest } from '@/components/chat/web-core-requests';

const SHARED_WITH_ME = 'core.sharing.chats.sharedWithMe.list';
const SHARED_BY_ME = 'core.sharing.chats.sharedByMe.list';
/** As the Files roots read: bootstrap awaits both lists. */
const LIST_TIMEOUT_MS = 10_000;

/**
 * Every page of one organization's list, under one deadline: a reply that
 * never comes rejects, and the organization takes the routes.
 */
async function allChats<T>(
  connection: WebCoreConnection,
  method: string,
  parse: (value: unknown) => { chats: T[]; nextCursor: string | null } | null,
  organizationId: string,
): Promise<T[]> {
  const chats: T[] = [];
  let cursor: string | null = null;
  // Timed here, not by the server against this browser's clock, which may be off.
  // A cleared timer, not AbortSignal.timeout: it stops when the read ends.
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

/** The web core when it serves both lists to this page; null for the routes. */
export function sharedChatsWebCore(
  connection: WebCoreConnection,
): WebCoreConnection | null {
  // False offline, so a refused or ended connection takes the routes too.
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
    (value) => SharedWithMeChatsListResultSchema.safeParse(value).data ?? null,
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
    (value) => SharedByMeChatsListResultSchema.safeParse(value).data ?? null,
    organizationId,
  );
}
