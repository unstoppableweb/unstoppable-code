import type { JSX } from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { GuestGateProvider } from '@/components/guest-gate';
import { RemoteContentImagePolicy } from '@/components/remote-content-image-policy';
import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { SharedBotDetailPage } from '@/components/remote-control/plugins/public/shared-bot-detail';
import { sharedDetailAudience } from '@/components/remote-control/plugins/shared-detail-params';
import { gateProtectedRoute } from '@/lib/account/protected-route-gate';
import {
  portalShareMetadata,
  portalShareViewer,
  recordPortalShareView,
  resolvePortalShare,
} from '../../../(protected)/portal/plugins/shared-detail-access';

interface PageProps {
  params: Promise<{ botId: string }>;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  return portalShareMetadata('bot', (await params).botId);
}

/**
 * `/portal/bots/[botId]`: a shared Bot (CAN-9526), the page a Bot share link
 * opens, as a compact landing without the portal's navigation (CAN-10052).
 * Old `/portal/plugins/bots/<id>` links redirect here (CAN-10095).
 *
 * Like shared Agents, a PUBLIC Bot is found by its link id (CAN-9780) and
 * renders for everyone, signed in or not. A Bot shared with a
 * team or organization is read with the member's own access: a guest is sent
 * to log in first, and an account that can't read it gets the same 404 as a
 * Bot that doesn't exist. Unlike Agents, no rollout flag gates the page.
 *
 * It sits OUTSIDE `(protected)` only to leave that layout's app frame and
 * rail behind. Access is unchanged because the page runs the same two gates
 * it ran inside it, the layout's first: `gateProtectedRoute` (the
 * `(protected)` layout's whole gate: session, account status, guest scoping
 * and 2FA, on the same `x-canopy-pathname`), then `resolvePortalShare` (the
 * plugins principal and the share read the page always ran). The wrappers the
 * layout gave it come along: the remote image policy for the Bot's Markdown
 * and the guest gate Add asks to sign in through.
 */
export default async function PortalSharedBotDetailRoutePage({
  params,
}: PageProps): Promise<JSX.Element> {
  const { botId } = await params;
  const requestHeaders = await headers();
  const access = await gateProtectedRoute({
    requestHeaders,
    currentPath: requestHeaders.get('x-canopy-pathname'),
  });
  const context = await resolvePortalShare('bot', botId);
  const { resolved } = context;
  const isGuest = access.kind !== 'user' || access.user.isAnonymous;
  const frame = (page: JSX.Element): JSX.Element => (
    <RemoteContentImagePolicy>
      <GuestGateProvider isGuest={isGuest}>{page}</GuestGateProvider>
    </RemoteContentImagePolicy>
  );
  if (resolved.source === 'unentitled') {
    return frame(
      <main className="mx-auto w-full max-w-md px-4 py-10">
        <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />
      </main>,
    );
  }
  if (resolved.kind !== 'bot') notFound();

  if (resolved.source === 'public') {
    const share = resolved.data;
    recordPortalShareView(context, {
      entityType: 'BOT',
      audience: 'PUBLIC',
      entityExternalId: share.externalId,
      actorUserId: (await portalShareViewer(context))?.id ?? null,
    });
    return frame(
      <SharedBotDetailPage
        bot={share.bot}
        authorUsername={share.authorUsername}
        // Rule T (CAN-9780): "Add" opens the link it came from, not the Bot.
        externalId={resolved.itemId}
        audience="PUBLIC"
        showDesktopCta={context.showDesktopCta}
        brand={context.brand}
      />,
    );
  }

  const detail = resolved.data;
  const audience = sharedDetailAudience(detail.shareScope);
  if (audience === null) notFound();
  return frame(
    <SharedBotDetailPage
      bot={detail.bot}
      // Members see the Bot without the sharer's public profile.
      authorUsername={null}
      externalId={detail.id}
      audience={audience}
      showDesktopCta={context.showDesktopCta}
      brand={context.brand}
    />,
  );
}
