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
import { RemoteControlPublicDetailFrame } from '@/components/remote-control/plugins/public/remote-control-public-detail-frame';
import { PublicPipelineDetailBody } from '@/components/remote-control/plugins/public/public-pipeline-detail';
import {
  RemoteControlSharedPipelineBody,
  RemoteControlSharedResourceDetailPage,
} from '@/components/remote-control/plugins/shared-resource-detail';
import { sharedResourceProvenance } from '@canopy/ui-app/sharing/sharedResourceProvenance';
import {
  sharedDetailAudience,
  sharedDetailOwnerName,
  sharedDetailVisibilityNote,
} from '@/components/remote-control/plugins/shared-detail-params';
import { projectPipelineDefinition } from '@/lib/pipelines/pipeline-definition-projection';
import { hashRawPipeline } from '@/lib/pipelines/pipeline-revisions';
import { hasSavedSharedPipelineCopy } from '@/lib/pipelines/pipeline-service';
import {
  portalShareMetadata,
  portalShareViewer,
  recordPortalShareView,
  resolvePortalShare,
} from '../../../shared-detail-access';

interface PageProps {
  params: Promise<{ pipelineId: string }>;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  return portalShareMetadata('pipeline', (await params).pipelineId);
}

export default async function PortalSharedPipelineDetailRoutePage({
  params,
}: PageProps) {
  const { pipelineId } = await params;
  const context = await resolvePortalShare('pipeline', pipelineId);
  const { resolved } = context;
  if (resolved.source === 'unentitled') {
    return <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />;
  }
  if (resolved.kind !== 'pipeline') notFound();

  if (resolved.source === 'public') {
    const share = resolved.data;
    const viewer = await portalShareViewer(context);
    const hasSavedCopy = viewer
      ? await hasSavedSharedPipelineCopy(viewer.id, context.id)
      : false;
    recordPortalShareView(context, {
      entityType: 'PIPELINE',
      audience: 'PUBLIC',
      entityExternalId: context.id,
      actorUserId: viewer?.id ?? null,
    });
    return (
      <RemoteControlPublicDetailFrame
        origin={
          getRequestOriginFromHeaders({ headers: context.requestHeaders })
            .origin
        }
        itemId={resolved.itemId}
        unshare={publicShareUnshare('pipeline', resolved.management)}
        sharedByYou={publicShareSharedByYou('pipeline', resolved.management)}
        structuredData={await marketplaceShareJsonLd(
          context.brand,
          'pipeline',
          context.id,
        )}
        kind="pipeline"
        title={share.pinnedName}
        testId="pipeline-share-page"
      >
        <PublicPipelineDetailBody
          shareId={context.id}
          share={share}
          projection={projectPipelineDefinition(
            share.pinnedRawPipeline,
            share.pinnedContentHash,
          )}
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
  const contentHash = hashRawPipeline(detail.rawPipeline);
  const projection = projectPipelineDefinition(detail.rawPipeline, contentHash);
  recordPortalShareView(context, {
    entityType: 'PIPELINE',
    audience,
    entityExternalId: context.id,
    actorUserId: (await portalShareViewer(context))?.id ?? null,
  });

  return (
    <RemoteControlSharedResourceDetailPage
      sharedByYou={sharedDetailSharedByYou(
        'pipeline',
        { ...detail, name: detail.name },
        detail.id,
      )}
      unshare={sharedDetailUnshare(
        'pipeline',
        { ...detail, name: detail.name },
        detail.id,
      )}
      origin={
        getRequestOriginFromHeaders({ headers: context.requestHeaders }).origin
      }
      kind="pipeline"
      relatedPublisher={ownerName}
      name={detail.name}
      description={detail.description}
      provenance={sharedResourceProvenance(detail, detail.createdBy.name)}
      visibilityNote={sharedDetailVisibilityNote(
        ownerName,
        audience,
        'workflow',
      )}
      install={{
        entity: 'pipeline',
        externalId: detail.id,
        audience,
        expectedPipelineContentHash: contentHash,
        expectedDistributionMode: 'definition_only',
      }}
      showDesktopCta={context.showDesktopCta}
    >
      <RemoteControlSharedPipelineBody
        definition={projection?.definition ?? null}
        truncated={projection?.truncated === true}
      />
    </RemoteControlSharedResourceDetailPage>
  );
}
