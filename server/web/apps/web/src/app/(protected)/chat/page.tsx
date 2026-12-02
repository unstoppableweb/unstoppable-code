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

/**
 * Chat-scoped viewport, shared with `/chat/<chatId>`. See `CHAT_VIEWPORT`.
 */
export const viewport: Viewport = CHAT_VIEWPORT;

/**
 * `/login?callbackURL=/chat`, i.e. exactly the URL `proxy.ts` builds for an
 * anonymous visitor. Reproducing it here keeps flag-off behavior identical now
 * that the proxy carves `/chat` out of its cookie check.
 */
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
    // No session at all. `proxy.ts` no longer bounces this path, and
    // `(protected)/layout.tsx` already applied the same flag check before
    // rendering us — this repeats it so the page is correct on its own rather
    // than by virtue of a caller two layers up, and so flag-off still lands on
    // the exact URL the proxy used to produce.
    //
    // Gated by the signed-out composer flag, not the guest mint: a send from
    // this entry saves the prompt and signs in to a real account, and nothing
    // here creates a `User` row (CAN-4769).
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
          // Picked here for the same reason the heading above is: rows chosen
          // during a client render would either mismatch what the server sent
          // or visibly swap after first paint. See `portal/suggestedPrompts`.
          suggestedPrompts={handoff.suggestedPrompts}
        />
      );
    }
    redirect(chatLoginRedirectPath());
  }

  // A guest has no cloud surface (CAN-6924): sign in, as the protected layout
  // sends them. Checked here too, as a client-side navigation (from the
  // Marketplace, say) reuses that layout without running it again.
  if (session.user.isAnonymous) redirect(chatLoginRedirectPath());

  // `canopy-cloud-agents` is now sufficient on its own: cloud chat no longer
  // rides inside the Remote Control surface it grew out of, and a browser guest
  // has no Remote Control entitlement to satisfy. Without cloud agents, the page
  // needs Remote Control over the direct relay, plus entitlement (CAN-5986).
  const cloudAgentsEnabled = await isCloudAgentsEnabledForBrowserUser(
    session.user,
  );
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
