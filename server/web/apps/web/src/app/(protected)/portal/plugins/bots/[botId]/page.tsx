import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { SharedBotDetailPage } from '@/components/remote-control/plugins/public/shared-bot-detail';
import { sharedDetailAudience } from '@/components/remote-control/plugins/shared-detail-params';
import {
  portalShareMetadata,
  portalShareViewer,
  recordPortalShareView,
  resolvePortalShare,
} from '../../shared-detail-access';

interface PageProps {
  params: Promise<{ botId: string }>;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  return portalShareMetadata('bot', (await params).botId);
}

/**
 * `/portal/plugins/bots/[botId]`: a shared Bot (CAN-9526), the page a Bot
 * share link opens.
 *
 * Like shared Agents, a PUBLIC Bot is found by its public share (or its
 * Bot's id) and renders for everyone, signed in or not. A Bot shared with a
 * team or organization is read with the member's own access: a guest is sent
 * to log in first, and an account that can't read it gets the same 404 as a
 * Bot that doesn't exist. Unlike Agents, no rollout flag gates the page.
 */
export default async function PortalSharedBotDetailRoutePage({
  params,
}: PageProps) {
  const { botId } = await params;
  const context = await resolvePortalShare('bot', botId);
  const { resolved } = context;
  if (resolved.source === 'unentitled') {
    return <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />;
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
    return (
      <SharedBotDetailPage
        bot={share.bot}
        authorUsername={share.authorUsername}
        externalId={share.externalId}
        audience="PUBLIC"
        showDesktopCta={context.showDesktopCta}
        brand={context.brand}
      />
    );
  }

  const detail = resolved.data;
  const audience = sharedDetailAudience(detail.shareScope);
  if (audience === null) notFound();
  return (
    <SharedBotDetailPage
      bot={detail.bot}
      // Members see the Bot without the sharer's public profile.
      authorUsername={null}
      externalId={detail.id}
      audience={audience}
      showDesktopCta={context.showDesktopCta}
      brand={context.brand}
    />
  );
}
