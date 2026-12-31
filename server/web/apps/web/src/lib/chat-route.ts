import type { SharedContainerSummary } from '@canopy/protocol/shared-containers';
import { CHAT_PAGE } from '@/lib/account-api-contracts';

export interface ChatRouteSharedChat {
  readonly container: SharedContainerSummary;
  readonly coreAgentSessionId: string;
}

const RESERVED_CHAT_SEGMENTS: ReadonlySet<string> = new Set(['archived']);

export const CHAT_ROUTE_NOTICE_PARAM = 'notice';
export const CHAT_UNAVAILABLE_NOTICE = 'chat-unavailable';

export const CHAT_UNAVAILABLE_MESSAGE =
  "Couldn't open that chat. It may have been deleted, or this account doesn't have access to it.";

export type ChatRouteLocation =
  | { readonly kind: 'new-task' }
  | { readonly kind: 'chat'; readonly chatId: string };

export function chatRoutePath(chatId: string): string {
  return `${CHAT_PAGE}/${encodeURIComponent(chatId)}`;
}

export function chatUnavailablePath(): string {
  return `${CHAT_PAGE}?${new URLSearchParams({
    [CHAT_ROUTE_NOTICE_PARAM]: CHAT_UNAVAILABLE_NOTICE,
  }).toString()}`;
}

export function chatArchivedPath(workspaceExternalId?: string | null): string {
  const params = new URLSearchParams({ view: 'archived' });
  if (workspaceExternalId) params.set('workspace', workspaceExternalId);
  return `${CHAT_PAGE}?${params.toString()}`;
}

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

export function isChatRoutePathname(
  pathname: string | null | undefined,
): boolean {
  return parseChatRoutePathname(pathname) !== null;
}
