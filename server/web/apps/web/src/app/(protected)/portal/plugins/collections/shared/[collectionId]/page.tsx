import { getRequestOriginFromHeaders } from '@/lib/request-origin';
import { marketplaceShareJsonLd } from '@/components/seo/marketplace-json-ld';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { RemoteControlPublicDetailFrame } from '@/components/remote-control/plugins/public/remote-control-public-detail-frame';
import { PublicCollectionDetailBody } from '@/components/remote-control/plugins/public/public-collection-detail';
import { RemoteControlSharedResourceDetailPage } from '@/components/remote-control/plugins/shared-resource-detail';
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
import { SharedCollectionContents } from '@/components/share/shared-collection-contents';
import {
  marketplaceLoginPath,
  marketplaceSharePath,
} from '@/lib/marketplace/marketplace-params';
import {
  portalShareMetadata,
  portalShareViewer,
  recordPortalShareView,
  resolvePortalShare,
} from '../../../shared-detail-access';

interface PageProps {
  params: Promise<{ collectionId: string }>;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  return portalShareMetadata('collection', (await params).collectionId);
}

/**
 * `/portal/plugins/collections/shared/[collectionId]`: a shared collection in
 * the Marketplace. The paired desktop's own collections keep
 * `/portal/plugins/collections/[collectionId]`.
 *
 * A public collection renders for everyone as its pinned snapshot, with Save
 * a copy for an account and a sign-in link for a guest. Otherwise a member
 * sees the collection shared with their team or organization; its Install
 * opens a deep link authorized against the recipient account.
 */
export default async function PortalSharedCollectionDetailRoutePage({
  params,
}: PageProps) {
  const { collectionId } = await params;
  const context = await resolvePortalShare('collection', collectionId);
  const { resolved } = context;
  if (resolved.source === 'unentitled') {
    return <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />;
  }
  if (resolved.kind !== 'collection') notFound();

  if (resolved.source === 'public') {
    const share = resolved.data;
    const viewer = await portalShareViewer(context);
    recordPortalShareView(context, {
      entityType: 'COLLECTION',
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
        structuredData={await marketplaceShareJsonLd(
          context.brand,
          'collection',
          context.id,
        )}
        kind="collection"
        unshare={publicShareUnshare('collection', resolved.management)}
        sharedByYou={publicShareSharedByYou('collection', resolved.management)}
        title={share.collection.name}
        testId="collection-share-page"
      >
        <PublicCollectionDetailBody
          share={share}
          showDesktopCta={context.showDesktopCta}
          // Chooses the affordance only; the save action checks the session.
          canSave={viewer !== null}
          signInHref={marketplaceLoginPath(
            marketplaceSharePath('collection', context.id),
          )}
          brand={context.brand}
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
      kind="collection"
      unshare={sharedDetailUnshare('collection', detail, detail.id)}
      sharedByYou={sharedDetailSharedByYou('collection', detail, detail.id)}
      name={detail.name}
      description={detail.description}
      provenance={sharedResourceProvenance(
        detail,
        detail.createdBy.name ?? detail.createdBy.email,
      )}
      visibilityNote={sharedDetailVisibilityNote(
        ownerName,
        audience,
        'collection',
      )}
      install={{
        entity: 'collection',
        externalId: detail.id,
        audience,
        expectedCollectionContentHash: detail.contentHash,
        expectedDistributionMode: detail.distributionMode ?? 'definition_only',
        ...(detail.distributionMode === 'package' && detail.package
          ? { expectedPackageDigest: detail.package.digest }
          : {}),
      }}
      showDesktopCta={context.showDesktopCta}
    >
      <SharedCollectionContents
        collection={detail.collection}
        requirements={detail.package?.environmentRequirements}
      />
    </RemoteControlSharedResourceDetailPage>
  );
}
