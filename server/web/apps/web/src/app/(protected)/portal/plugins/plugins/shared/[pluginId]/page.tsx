import { getRequestOriginFromHeaders } from '@/lib/request-origin';
import { marketplaceShareJsonLd } from '@/components/seo/marketplace-json-ld';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { RemoteControlPublicDetailFrame } from '@/components/remote-control/plugins/public/remote-control-public-detail-frame';
import { PublicPluginDetailBody } from '@/components/remote-control/plugins/public/public-plugin-detail';
import {
  RemoteControlSharedPluginBody,
  RemoteControlSharedResourceDetailPage,
} from '@/components/remote-control/plugins/shared-resource-detail';
import { sharedResourceProvenance } from '@canopy/ui-app/sharing/sharedResourceProvenance';
import {
  sharedDetailAudience,
  sharedDetailOwnerName,
  sharedDetailVisibilityNote,
} from '@/components/remote-control/plugins/shared-detail-params';
import {
  publicShareSharedByYou,
  publicShareUnshare,
  sharedDetailSharedByYou,
  sharedDetailUnshare,
} from '@/components/remote-control/plugins/shared-detail-unshare';
import {
  portalShareMetadata,
  portalShareViewer,
  recordPortalShareView,
  resolvePortalShare,
} from '../../../shared-detail-access';

interface PageProps {
  params: Promise<{ pluginId: string }>;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  return portalShareMetadata('plugin', (await params).pluginId);
}

export default async function PortalSharedPluginDetailRoutePage({
  params,
}: PageProps) {
  const { pluginId } = await params;
  const context = await resolvePortalShare('plugin', pluginId);
  const { resolved } = context;
  if (resolved.source === 'unentitled') {
    return <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />;
  }
  if (resolved.kind !== 'plugin') notFound();

  if (resolved.source === 'public') {
    const share = resolved.data;
    recordPortalShareView(context, {
      entityType: 'PLUGIN',
      audience: 'PUBLIC',
      entityExternalId: share.externalId,
      actorUserId: (await portalShareViewer(context))?.id ?? null,
    });
    return (
      <RemoteControlPublicDetailFrame
        copyInBody={Boolean(resolved.catalogDetail)}
        origin={
          getRequestOriginFromHeaders({ headers: context.requestHeaders })
            .origin
        }
        itemId={resolved.itemId}
        structuredData={await marketplaceShareJsonLd(
          context.brand,
          'plugin',
          context.id,
        )}
        kind="plugin"
        unshare={
          resolved.catalogDetail
            ? undefined
            : publicShareUnshare('plugin', resolved.management)
        }
        sharedByYou={
          resolved.catalogDetail
            ? undefined
            : publicShareSharedByYou('plugin', resolved.management)
        }
        title={share.name}
        testId="plugin-share-page"
      >
        <PublicPluginDetailBody
          origin={
            getRequestOriginFromHeaders({ headers: context.requestHeaders })
              .origin
          }
          itemId={resolved.itemId}
          unshare={
            resolved.catalogDetail
              ? publicShareUnshare('plugin', resolved.management)
              : undefined
          }
          sharedByYou={
            resolved.catalogDetail
              ? publicShareSharedByYou('plugin', resolved.management)
              : undefined
          }
          share={share}
          showDesktopCta={context.showDesktopCta}
          brand={context.brand}
          catalogDetail={resolved.catalogDetail}
        />
      </RemoteControlPublicDetailFrame>
    );
  }

  const detail = resolved.data;
  const audience = sharedDetailAudience(detail.shareScope);
  if (audience === null) notFound();
  const ownerName = sharedDetailOwnerName(detail.owner);

  return (
    <RemoteControlSharedResourceDetailPage
      origin={
        getRequestOriginFromHeaders({ headers: context.requestHeaders }).origin
      }
      kind="plugin"
      unshare={sharedDetailUnshare('plugin', detail, detail.externalId)}
      sharedByYou={sharedDetailSharedByYou('plugin', detail, detail.externalId)}
      name={detail.name}
      description={detail.description}
      provenance={sharedResourceProvenance(detail, detail.createdBy.name)}
      visibilityNote={sharedDetailVisibilityNote(ownerName, audience, 'plugin')}
      install={{ entity: 'plugin', externalId: detail.externalId, audience }}
      showDesktopCta={context.showDesktopCta}
    >
      <RemoteControlSharedPluginBody
        pluginRef={detail.ref}
        marketplaceOrigin={detail.marketplaceOrigin}
      />
    </RemoteControlSharedResourceDetailPage>
  );
}
