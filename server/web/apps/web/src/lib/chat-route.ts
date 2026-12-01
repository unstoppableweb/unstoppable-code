/**
 * The web chat URL shape (REG-3030).
 *
 * `/chat` is New Task and `/chat/<chatId>` is one cloud chat, addressed by its
 * Core external id (the UUID the `/api/cloud/chats/[chatId]` routes take). The
 * server page, the chat shell's URL sync, the sidebar handoff from other
 * routes, and the guest confinement guards all read the shape from here so
 * they cannot disagree about which paths are the chat surface.
 *
 * Isomorphic: pure string logic, safe for the proxy, server components, and
 * client components alike.
 */

import type { SharedContainerSummary } from '@canopy/protocol/shared-containers';
import { CHAT_PAGE } from '@/lib/account-api-contracts';

/**
 * A chat shared with the signed-in account that a `/chat/<chatId>` load was
 * authorized for. The server resolves it before rendering, and the page lists
 * the chat from it, so the link opens even when the page's own shared-chat
 * discovery comes back incomplete (that discovery fails softly, per
 * organization and per chat).
 */
export interface ChatRouteSharedChat {
  /** The share, as this account's shared-with-me listing describes it. */
  readonly container: SharedContainerSummary;
  /** The chat's Core session, which the listing learns from discovery. */
  readonly coreAgentSessionId: string;
}

/**
 * Static children of `/chat` that are real routes, never chat ids. `archived`
 * is the bookmark redirect to `/chat?view=archived`.
 */
const RESERVED_CHAT_SEGMENTS: ReadonlySet<string> = new Set(['archived']);

/**
 * Query parameter the server sets when it sends an unopenable chat link back
 * to `/chat`. The shell shows the notice once and removes the parameter.
 */
export const CHAT_ROUTE_NOTICE_PARAM = 'notice';
export const CHAT_UNAVAILABLE_NOTICE = 'chat-unavailable';

/** Shown when a chat link cannot be opened, whatever the reason. */
export const CHAT_UNAVAILABLE_MESSAGE =
  "Couldn't open that chat. It may have been deleted, or this account doesn't have access to it.";

export type ChatRouteLocation =
  | { readonly kind: 'new-task' }
  | { readonly kind: 'chat'; readonly chatId: string };

/** `/chat/<chatId>` for a cloud chat's external id. */
export function chatRoutePath(chatId: string): string {
  return `${CHAT_PAGE}/${encodeURIComponent(chatId)}`;
}

/** `/chat?notice=chat-unavailable`, where an unopenable chat link lands. */
export function chatUnavailablePath(): string {
  return `${CHAT_PAGE}?${new URLSearchParams({
    [CHAT_ROUTE_NOTICE_PARAM]: CHAT_UNAVAILABLE_NOTICE,
  }).toString()}`;
}

/**
 * The Archived and deleted view hosted inside `/chat`: one project's list, or
 * every project's when no workspace is named.
 */
export function chatArchivedPath(workspaceExternalId?: string | null): string {
  const params = new URLSearchParams({ view: 'archived' });
  if (workspaceExternalId) params.set('workspace', workspaceExternalId);
  return `${CHAT_PAGE}?${params.toString()}`;
}

/**
 * Which chat surface a pathname addresses, or `null` for any other route.
 * Accepts a trailing slash and ignores a query string, so it can read
 * `x-canopy-pathname` as well as `usePathname()`.
 */
export function parseChatRoutePathname(
  pathname: string | null | undefined,
): ChatRouteLocation | null {
  if (!pathname) return null;
  const path = pathname.split('?')[0]?.split('#')[0] ?? '';
  const trimmed =
    path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  if (trimmed === CHAT_PAGE) return { kind: 'new-task' };
  if (!trimmed.startsWith(`${CHAT_PAGE}/`)) return null;
  const segment = trimmed.slice(CHAT_PAGE.length + 1);
  if (segment === '' || segment.includes('/')) return null;
  let chatId: string;
  try {
    chatId = decodeURIComponent(segment);
  } catch {
    return null;
  }
  if (chatId === '' || RESERVED_CHAT_SEGMENTS.has(chatId)) return null;
  return { kind: 'chat', chatId };
}

/** Whether a pathname is `/chat` or one chat's `/chat/<chatId>`. */
export function isChatRoutePathname(
  pathname: string | null | undefined,
): boolean {
  return parseChatRoutePathname(pathname) !== null;
}
