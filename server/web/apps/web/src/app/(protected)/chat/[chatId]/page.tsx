import type { Viewport } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import {
  protectedRouteLoginPath,
  requireProtectedRouteUser,
} from '@/lib/account/protected-route-gate';
import { isCloudAgentsEnabledForBrowserUser } from '@/lib/feature-flags/cloud';
import { resolveCloudChatRoute } from '@/lib/cloud/cloud-chat-route';
import {
  chatArchivedPath,
  chatRoutePath,
  chatUnavailablePath,
} from '@/lib/chat-route';
import {
  CHAT_VIEWPORT,
  renderSignedInChatPage,
  type ChatRouteSearchParams,
} from '../chat-route-page';

interface ChatThreadRoutePageProps {
  readonly params: Promise<{ readonly chatId: string }>;
  readonly searchParams?: Promise<ChatRouteSearchParams>;
}

export const viewport: Viewport = CHAT_VIEWPORT;

/** The request's query string, as `?…` or empty, for redirects that keep it. */
function searchSuffix(search: ChatRouteSearchParams): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (typeof value === 'string') params.append(key, value);
    else if (Array.isArray(value))
      for (const item of value) params.append(key, item);
  }
  const query = params.toString();
  return query === '' ? '' : `?${query}`;
}

/**
 * One cloud chat's own URL (REG-3030). The page resolves the chat for the
 * signed-in user and renders the same chat surface as `/chat`, opened on that
 * chat. Anything it cannot open goes to `/chat` with a notice, whatever the
 * reason, so the URL never reveals whether another account's chat exists.
 * An owner's archived chat goes to the Archived and deleted view that can
 * restore it instead.
 *
 * Next.js does not re-run the protected layout on a client-side navigation, so
 * before resolving anything the page runs the layout's own access gate
 * (`requireProtectedRouteUser`): signed out or INACTIVE goes to
 * `/login?callbackURL=<this path>`, PENDING to `/pending`, and a lapsed 2FA
 * proof to the step-up. Only an account that passes it can get a chat into the
 * RSC payload.
 */
export default async function ChatThreadRoutePage({
  params,
  searchParams,
}: ChatThreadRoutePageProps) {
  const [{ chatId }, search] = await Promise.all([
    params,
    searchParams ?? Promise.resolve({}),
  ]);
  const requestHeaders = await headers();
  const here = `${chatRoutePath(chatId)}${searchSuffix(search)}`;

  const accountUser = await requireProtectedRouteUser({
    requestHeaders,
    currentPath: here,
  });
  const session = await auth.api.getSession({ headers: requestHeaders });
  if (!session) redirect(protectedRouteLoginPath(here));

  // Only cloud chats have URLs. Without cloud agents the chat surface is
  // Remote Control alone, which keeps its selection in the page.
  const cloudAgentsEnabled = await isCloudAgentsEnabledForBrowserUser(
    session.user,
  );
  if (!cloudAgentsEnabled) redirect(chatUnavailablePath());

  const resolution = await resolveCloudChatRoute(accountUser, chatId);
  if (resolution.kind === 'unavailable') redirect(chatUnavailablePath());
  if (resolution.kind === 'archived') {
    redirect(chatArchivedPath(resolution.workspaceExternalId));
  }
  // A differently cased id names the same chat; settle on the canonical URL so
  // the shell's URL sync compares like with like.
  if (resolution.chatId !== chatId) {
    redirect(`${chatRoutePath(resolution.chatId)}${searchSuffix(search)}`);
  }

  return renderSignedInChatPage({
    requestHeaders,
    session,
    searchParams: Promise.resolve(search),
    cloudAgentsEnabled,
    routeChatId: resolution.chatId,
    ...(resolution.sharedChat === undefined
      ? {}
      : { routeSharedChat: resolution.sharedChat }),
    accountUser,
  });
}
