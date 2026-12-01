import { getRequestOriginFromHeaders } from '@/lib/request-origin';
import { marketplaceShareJsonLd } from '@/components/seo/marketplace-json-ld';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { RemoteControlPublicDetailFrame } from '@/components/remote-control/plugins/public/remote-control-public-detail-frame';
import { PublicSkillDetailBody } from '@/components/remote-control/plugins/public/public-skill-detail';
import {
  RemoteControlSharedResourceDetailPage,
  RemoteControlSharedSkillBody,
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
import { CapabilityPackageSummarySection } from '@/components/share/capability-package-summary';
import type { MarketplaceSkillShare } from '@/lib/plugin-marketplaces/marketplace-skills';
import {
  hasSavedSharedSkillCopy,
  type PublicSkillShareView,
} from '@/lib/skills/skill-service';
import {
  portalShareMetadata,
  portalShareViewer,
  recordPortalShareView,
  resolvePortalShare,
} from '../../../shared-detail-access';

interface PageProps {
  params: Promise<{ skillId: string }>;
}

/** A publisher catalog skill carries its own provenance. */
function isPublisherSkill(
  share: PublicSkillShareView | MarketplaceSkillShare,
): share is MarketplaceSkillShare {
  return 'publisher' in share;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  return portalShareMetadata('skill', (await params).skillId);
}

/**
 * `/portal/plugins/skills/shared/[skillId]`: a shared skill in the
 * Marketplace. A public skill (a community share or a publisher's) renders
 * for everyone from its pinned snapshot; otherwise a member sees the skill
 * shared with their team or organization, read with their own access.
 */
export default async function PortalSharedSkillDetailRoutePage({
  params,
}: PageProps) {
  const { skillId } = await params;
  const context = await resolvePortalShare('skill', skillId);
  const { resolved } = context;
  if (resolved.source === 'unentitled') {
    return <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />;
  }
  if (resolved.kind !== 'skill') notFound();

  if (resolved.source === 'public') {
    const share = resolved.data;
    const publisher = isPublisherSkill(share) ? share.publisher : undefined;
    const viewer = await portalShareViewer(context);
    // The signed-in account already saved THIS pinned version: the primary
    // becomes Try now. A publisher skill has no saved-copy state.
    const hasSavedCopy =
      !publisher && viewer
        ? await hasSavedSharedSkillCopy(viewer.id, context.id)
        : false;
    if (!publisher) {
      recordPortalShareView(context, {
        entityType: 'SKILL',
        audience: 'PUBLIC',
        entityExternalId: context.id,
        actorUserId: viewer?.id ?? null,
      });
    }
    return (
      <RemoteControlPublicDetailFrame
        origin={
          getRequestOriginFromHeaders({ headers: context.requestHeaders })
            .origin
        }
        itemId={resolved.itemId}
        structuredData={await marketplaceShareJsonLd(
          context.brand,
          'skill',
          context.id,
        )}
        kind="skill"
        unshare={publicShareUnshare('skill', resolved.management)}
        sharedByYou={publicShareSharedByYou('skill', resolved.management)}
        title={share.pinnedName}
        testId="skill-share-page"
      >
        <PublicSkillDetailBody
          shareId={context.id}
          share={share}
          publisher={publisher}
          audience="PUBLIC"
          showDesktopCta={context.showDesktopCta}
          hasSavedCopy={hasSavedCopy}
          brand={context.brand}
        />
      </RemoteControlPublicDetailFrame>
    );
  }

  const detail = resolved.data;
  const audience = sharedDetailAudience(detail.shareScope);
  if (audience === null) notFound();
  const ownerName = sharedDetailOwnerName(detail.owner);
  recordPortalShareView(context, {
    entityType: 'SKILL',
    audience,
    entityExternalId: context.id,
    actorUserId: (await portalShareViewer(context))?.id ?? null,
  });

  return (
    <RemoteControlSharedResourceDetailPage
      origin={
        getRequestOriginFromHeaders({ headers: context.requestHeaders }).origin
      }
      kind="skill"
      relatedPublisher={ownerName}
      unshare={sharedDetailUnshare('skill', detail, detail.id)}
      sharedByYou={sharedDetailSharedByYou('skill', detail, detail.id)}
      name={detail.name}
      description={detail.description}
      provenance={sharedResourceProvenance(
        detail,
        detail.createdBy.name ?? detail.createdBy.email,
      )}
      visibilityNote={sharedDetailVisibilityNote(ownerName, audience, 'skill')}
      install={{ entity: 'skill', externalId: detail.id, audience }}
      showDesktopCta={context.showDesktopCta}
    >
      {detail.distributionMode === 'package' && detail.package && (
        <CapabilityPackageSummarySection
          entity="skill"
          distributionMode="package"
          summary={detail.package}
        />
      )}
      <RemoteControlSharedSkillBody
        name={detail.name}
        rawSkill={detail.rawSkill}
      />
    </RemoteControlSharedResourceDetailPage>
  );
}
