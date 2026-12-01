import { getRequestOriginFromHeaders } from '@/lib/request-origin';
import { marketplaceShareJsonLd } from '@/components/seo/marketplace-json-ld';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import type { ShareablePluginRef } from '@canopy/protocol/plugins';
import { AgentDefinitionSummary } from '@canopy/ui-shared/components/AgentDefinitionSummary';
import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { RemoteControlPublicDetailFrame } from '@/components/remote-control/plugins/public/remote-control-public-detail-frame';
import {
  PublicAgentDetailBody,
  publicAgentDetailHeader,
} from '@/components/remote-control/plugins/public/public-agent-detail';
import { RemoteControlSharedAgentDetailPage } from '@/components/remote-control/plugins/shared-agent-detail';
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
import {
  portalShareMetadata,
  portalShareViewer,
  recordPortalShareView,
  resolvePortalShare,
} from '../../shared-detail-access';

interface PageProps {
  params: Promise<{ agentId: string }>;
}

function pluginName(ref: ShareablePluginRef): string {
  return ref.type === 'skill' ? ref.skill_name : ref.plugin_name;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  return portalShareMetadata('agent', (await params).agentId);
}

/**
 * `/portal/plugins/agents/[agentId]`: a shared agent in the Marketplace.
 *
 * The id names one of two things, tried in this order. A PUBLIC agent is
 * addressed by its public share row and renders for everyone, independently
 * of the shared-agents rollout flag. An agent shared with a team or
 * organization is addressed by the agent itself and is read with the member's
 * own access; that branch sits behind the rollout flag, so with the flag off
 * it does not exist.
 */
export default async function PortalSharedAgentDetailRoutePage({
  params,
}: PageProps) {
  const { agentId } = await params;
  const context = await resolvePortalShare('agent', agentId);
  const { resolved } = context;
  if (resolved.source === 'unentitled') {
    return <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />;
  }
  if (resolved.kind !== 'agent') notFound();

  if (resolved.source === 'public') {
    const share = resolved.data;
    recordPortalShareView(context, {
      entityType: 'AGENT',
      audience: 'PUBLIC',
      entityExternalId: share.externalId,
      actorUserId: (await portalShareViewer(context))?.id ?? null,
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
          'agent',
          context.id,
        )}
        kind="agent"
        unshare={publicShareUnshare('agent', resolved.management)}
        sharedByYou={publicShareSharedByYou('agent', resolved.management)}
        title={share.agent.name}
        header={publicAgentDetailHeader(share)}
        testId="agent-share-page"
      >
        <PublicAgentDetailBody
          share={share}
          showDesktopCta={context.showDesktopCta}
          brand={context.brand}
        />
      </RemoteControlPublicDetailFrame>
    );
  }

  const detail = resolved.data;
  const audience = sharedDetailAudience(detail.shareScope);
  if (audience === null) notFound();
  const ownerName = sharedDetailOwnerName(detail.owner);

  const packageSummary =
    detail.distributionMode === 'package' && detail.package ? (
      <CapabilityPackageSummarySection
        entity="agent"
        distributionMode="package"
        summary={detail.package}
      />
    ) : null;
  return (
    <RemoteControlSharedAgentDetailPage
      agent={detail}
      packageSummary={packageSummary}
      origin={
        getRequestOriginFromHeaders({ headers: context.requestHeaders }).origin
      }
      unshare={sharedDetailUnshare('agent', detail, detail.id)}
      sharedByYou={sharedDetailSharedByYou('agent', detail, detail.id)}
      name={detail.agent.name}
      description={null}
      provenance={sharedResourceProvenance(
        detail,
        detail.createdBy.name ?? detail.createdBy.email,
      )}
      visibilityNote={sharedDetailVisibilityNote(
        ownerName,
        audience,
        'model preset',
      )}
      install={{ entity: 'agent', externalId: detail.id, audience }}
      showDesktopCta={context.showDesktopCta}
    >
      {packageSummary}
      <AgentDefinitionSummary
        baseModel={detail.agent.baseModel}
        instructions={detail.agent.instructions}
        plugins={detail.agent.plugins.map((ref) => ({
          key: JSON.stringify(ref),
          label: pluginName(ref),
        }))}
      />
    </RemoteControlSharedAgentDetailPage>
  );
}
