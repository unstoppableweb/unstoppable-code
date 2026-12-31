import type { Viewport } from 'next';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { getRequestSession } from '@/lib/account/request-session';
import { GuestChatEntry } from '@/components/chat/guest-chat-entry';
import { CALLBACK_URL_PARAM } from '@/lib/callback-url';
import { AUTH_NAV_ROUTES, CHAT_PAGE } from '@/lib/account-api-contracts';
import { isSignedOutComposerEnabledForAnonymous } from '@/lib/feature-flags/signed-out-composer';
import { isRemoteControlAvailableAndEntitledForBrowserUser } from '@/lib/feature-flags/remote-control-availability';
import { isCloudAgentsEnabledForBrowserUser } from '@/lib/feature-flags/cloud';
import { layoutTierForUserAgent } from '@/lib/mobile-user-agent';
import { loadCloudModelCatalogForAnonymous } from '@/lib/cloud/model-catalog';
import {
  CHAT_VIEWPORT,
  renderSignedInChatPage,
  selectRequestNewTaskHandoff,
  type ChatRouteSearchParams,
} from './chat-route-page';

interface ChatRoutePageProps {
  readonly searchParams?: Promise<ChatRouteSearchParams>;
}

export const viewport: Viewport = CHAT_VIEWPORT;

function chatLoginRedirectPath(): string {
  return `${AUTH_NAV_ROUTES.login}?${new URLSearchParams({
    [CALLBACK_URL_PARAM]: CHAT_PAGE,
  }).toString()}`;
}

export default async function ChatRoutePage({
  searchParams,
}: ChatRoutePageProps = {}) {
  const requestHeaders = await headers();
  const session = await getRequestSession();

  if (!session) {
    if (await isSignedOutComposerEnabledForAnonymous()) {
      const [handoff, availableModels] = await Promise.all([
        selectRequestNewTaskHandoff(searchParams),
        loadCloudModelCatalogForAnonymous(),
      ]);
      return (
        <GuestChatEntry
          sidebarFrameAvailable
          availableModels={availableModels}
          newTaskHeading={handoff.heading.heading}
          newTaskHeadingIndex={handoff.heading.index}
          layoutTier={layoutTierForUserAgent(requestHeaders.get('user-agent'))}
          suggestedPrompts={handoff.suggestedPrompts}
        />
      );
    }
    redirect(chatLoginRedirectPath());
  }

  if (session.user.isAnonymous) redirect(chatLoginRedirectPath());

  const cloudAgentsEnabled = await isCloudAgentsEnabledForBrowserUser();
  if (!cloudAgentsEnabled) {
    if (
      !(await isRemoteControlAvailableAndEntitledForBrowserUser(session.user))
    ) {
      notFound();
    }
  }

  return renderSignedInChatPage({
    requestHeaders,
    session,
    searchParams,
    cloudAgentsEnabled,
  });
}
