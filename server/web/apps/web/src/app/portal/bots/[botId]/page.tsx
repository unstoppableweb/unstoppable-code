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
      authorUsername={null}
      externalId={detail.id}
      audience={audience}
      showDesktopCta={context.showDesktopCta}
      brand={context.brand}
    />,
  );
}
