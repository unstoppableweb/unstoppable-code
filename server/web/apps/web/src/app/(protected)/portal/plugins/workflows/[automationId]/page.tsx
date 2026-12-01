import {
  publicShareUnshare,
  publicShareSharedByYou,
  sharedDetailSharedByYou,
  sharedDetailUnshare,
} from '@/components/remote-control/plugins/shared-detail-unshare';
import { getRequestOriginFromHeaders } from '@/lib/request-origin';
import { marketplaceShareJsonLd } from '@/components/seo/marketplace-json-ld';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { RemoteControlAutomationDetailPage } from '@/components/remote-control/plugins/automation-detail';
import { RemoteControlPublicDetailFrame } from '@/components/remote-control/plugins/public/remote-control-public-detail-frame';
import { PublicAutomationDetailBody } from '@/components/remote-control/plugins/public/public-automation-detail';
import {
  sharedDetailAttribution,
  sharedDetailAudience,
} from '@/components/remote-control/plugins/shared-detail-params';
import {
  portalShareMetadata,
  portalShareViewer,
  recordPortalShareView,
  resolvePortalShare,
} from '../../shared-detail-access';

interface PageProps {
  params: Promise<{ automationId: string }>;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  return portalShareMetadata('automation', (await params).automationId);
}

/**
 * `/portal/plugins/workflows/[automationId]`: a shared workflow (an automation
 * record) in the Marketplace. The pre-CAN-7533 `/portal/plugins/automations/*`
 * paths redirect here (`marketplace-redirects.ts`).
 *
 * The id names the automation item or an existing legacy public-share row.
 * A PUBLIC automation resolves either identity and renders for everyone from
 * its pinned snapshot. An automation shared with a team or organization is addressed by
 * the automation itself and is read with the member's own access. Either way
 * the install hands off to the desktop, pinned to the document on the page.
 */
export default async function PortalSharedAutomationDetailRoutePage({
  params,
}: PageProps) {
  const { automationId } = await params;
  const context = await resolvePortalShare('automation', automationId);
  const { resolved } = context;
  if (resolved.source === 'unentitled') {
    return <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />;
  }
  if (resolved.kind !== 'automation') notFound();
  const viewer = await portalShareViewer(context);

  if (resolved.source === 'public') {
    const share = resolved.data;
    recordPortalShareView(context, {
      entityType: 'AUTOMATION',
      audience: 'PUBLIC',
      entityExternalId: share.externalId,
      actorUserId: viewer?.id ?? null,
    });
    return (
      <RemoteControlPublicDetailFrame
        origin={
          getRequestOriginFromHeaders({ headers: context.requestHeaders })
            .origin
        }
        itemId={resolved.itemId}
        unshare={publicShareUnshare('automation', resolved.management)}
        sharedByYou={publicShareSharedByYou('automation', resolved.management)}
        structuredData={await marketplaceShareJsonLd(
          context.brand,
          'automation',
          context.id,
        )}
        kind="automation"
        title={share.automation.name}
        testId="automation-share-page"
      >
        <PublicAutomationDetailBody
          shareId={share.externalId}
          automation={share.automation}
          contentHash={share.contentHash}
          distributionMode={share.distributionMode}
          capabilityPackage={share.package}
          authorUsername={share.authorUsername}
          audience="PUBLIC"
          showDesktopCta={context.showDesktopCta}
          brand={context.brand}
        />
      </RemoteControlPublicDetailFrame>
    );
  }

  const detail = resolved.data;
  const audience = sharedDetailAudience(detail.shareScope);
  // A private share is its owner's alone and never lists in the Marketplace.
  if (audience === null) notFound();
  const ownerName = 'name' in detail.owner ? detail.owner.name : null;
  recordPortalShareView(context, {
    entityType: 'AUTOMATION',
    audience,
    entityExternalId: context.id,
    actorUserId: viewer?.id ?? null,
  });

  return (
    <RemoteControlAutomationDetailPage
      origin={
        getRequestOriginFromHeaders({ headers: context.requestHeaders }).origin
      }
      sharedByYou={sharedDetailSharedByYou(
        'automation',
        { ...detail, name: detail.automation.name },
        detail.id,
      )}
      unshare={sharedDetailUnshare(
        'automation',
        { ...detail, name: detail.automation.name },
        detail.id,
      )}
      name={detail.automation.name}
      description={detail.automation.description}
      attribution={sharedDetailAttribution(
        detail.createdBy.name ?? detail.createdBy.email,
        ownerName ?? null,
      )}
      visibilityNote={`Only members of ${ownerName ?? 'this project'} can view this automation.`}
      automation={detail.automation}
      install={{
        kind: 'share',
        externalId: detail.id,
        contentHash: detail.contentHash,
        audience,
      }}
      showDesktopCta={context.showDesktopCta}
      listing={{ kind: 'shared', summary: detail }}
    />
  );
}
