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

  const cloudAgentsEnabled = await isCloudAgentsEnabledForBrowserUser();
  if (!cloudAgentsEnabled) redirect(chatUnavailablePath());

  const resolution = await resolveCloudChatRoute(accountUser, chatId);
  if (resolution.kind === 'unavailable') redirect(chatUnavailablePath());
  if (resolution.kind === 'archived') {
    redirect(chatArchivedPath(resolution.workspaceExternalId));
  }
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
