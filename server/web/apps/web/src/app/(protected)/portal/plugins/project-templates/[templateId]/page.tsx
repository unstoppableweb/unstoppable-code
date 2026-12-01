import { marketplaceShareJsonLd } from '@/components/seo/marketplace-json-ld';
import {
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsRowsValue,
} from '@canopy/ui-shared/components/settings/SettingsRows';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { INSTALL_CONTENT_CHANGED_PARAM } from '@/components/remote-control/plugins/project-templates/install-resume-path';
import { RemoteControlPublicDetailFrame } from '@/components/remote-control/plugins/public/remote-control-public-detail-frame';
import { PublicTemplateDetailBody } from '@/components/remote-control/plugins/public/public-template-detail';
import { RemoteControlSharedResourceDetailPage } from '@/components/remote-control/plugins/shared-resource-detail';
import { sharedWorkspaceTemplateProvenance } from '@canopy/ui-app/sharing/sharedResourceProvenance';
import {
  sharedDetailOwnerName,
  sharedDetailVisibilityNote,
  type SharedDetailAudience,
} from '@/components/remote-control/plugins/shared-detail-params';
import {
  getInstalledWorkspaceTemplateExternalId,
  listWorkspaceTemplateShares,
} from '@/lib/workspace-templates/workspace-template-service';
import {
  portalShareMetadata,
  portalShareViewer,
  recordPortalShareView,
  resolvePortalShare,
} from '../../shared-detail-access';

interface PageProps {
  params: Promise<{ templateId: string }>;
  /**
   * Only `changed=1` is read, and only to explain a refusal: the install
   * resume route sets it when an install was rejected because the template
   * was edited after the visitor reviewed it.
   */
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  return portalShareMetadata('blueprint', (await params).templateId);
}

/**
 * `/portal/plugins/project-templates/[templateId]`: a shared project template
 * in the Marketplace, addressed by its share row.
 *
 * A public template renders for everyone — its visitor may have neither an
 * account nor the desktop app — with the one install action that resolves
 * that for them. Otherwise a member sees the template shared with their team
 * or organization. Install resume lives one segment below, at `./install`,
 * and always requires an account.
 */
export default async function PortalSharedProjectTemplateDetailRoutePage({
  params,
  searchParams,
}: PageProps) {
  const { templateId } = await params;
  const context = await resolvePortalShare('blueprint', templateId);
  const { resolved } = context;
  if (resolved.source === 'unentitled') {
    return <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />;
  }
  if (resolved.kind !== 'blueprint') notFound();
  const viewer = await portalShareViewer(context);

  if (resolved.source === 'public') {
    const share = resolved.data;
    const contentChanged =
      (await searchParams)?.[INSTALL_CONTENT_CHANGED_PARAM] === '1';
    recordPortalShareView(context, {
      entityType: 'WORKSPACE_TEMPLATE',
      audience: 'PUBLIC',
      entityExternalId: context.id,
      actorUserId: viewer?.id ?? null,
    });
    const installedWorkspaceExternalId = viewer
      ? await getInstalledWorkspaceTemplateExternalId(viewer.id, context.id)
      : null;
    return (
      <RemoteControlPublicDetailFrame
        structuredData={await marketplaceShareJsonLd(
          context.brand,
          'blueprint',
          context.id,
        )}
        kind="blueprint"
        title={share.template.name}
        testId="workspace-template-share-page"
      >
        <PublicTemplateDetailBody
          shareId={context.id}
          share={share}
          // Chooses the path only; the install action checks the session.
          signedIn={viewer !== null}
          installedWorkspaceExternalId={installedWorkspaceExternalId}
          contentChanged={contentChanged}
          desktopFirst={context.showDesktopCta}
          brand={context.brand}
        />
      </RemoteControlPublicDetailFrame>
    );
  }

  const snapshot = resolved.data;
  if (viewer === null) notFound();
  const summary = (await listWorkspaceTemplateShares(viewer)).shares.find(
    (item) => item.externalId === context.id,
  );
  if (!summary || summary.audience === 'PUBLIC') notFound();
  const audience: SharedDetailAudience = summary.audience;
  const ownerName = sharedDetailOwnerName(summary.owner);

  return (
    <RemoteControlSharedResourceDetailPage
      kind="blueprint"
      name={summary.name}
      description={summary.description}
      provenance={sharedWorkspaceTemplateProvenance(summary)}
      visibilityNote={sharedDetailVisibilityNote(
        ownerName,
        audience,
        'project template',
      )}
      install={{
        entity: 'workspace',
        externalId: summary.externalId,
        audience,
        expectedWorkspaceTemplateContentHash: summary.pinnedContentHash,
      }}
      showDesktopCta={context.showDesktopCta}
    >
      <SettingsRowsSection title="Details">
        <SettingsRowsGroup>
          <SettingsRowsRow
            fact
            label="Plugins"
            control={
              <SettingsRowsValue>
                {snapshot.template.plugins.length}
              </SettingsRowsValue>
            }
          />
          <SettingsRowsRow
            fact
            label="Skills"
            control={
              <SettingsRowsValue>
                {snapshot.template.customSkills.length}
              </SettingsRowsValue>
            }
          />
        </SettingsRowsGroup>
      </SettingsRowsSection>
    </RemoteControlSharedResourceDetailPage>
  );
}
