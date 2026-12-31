'use client';

import { isMarketplaceShareLinkKind } from '@canopy/protocol/marketplace';

import { useMemo, type JSX, type ReactNode } from 'react';
import {
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsRowsValue,
} from '@canopy/ui-shared/components';
import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  type PipelineDistributionMode,
} from '@canopy/protocol/pipelines';
import type { RemoteControlPipelineDefinitionViewModel } from '@canopy/protocol/remote-control/shell';
import type { ShareablePluginRef } from '@canopy/protocol/plugins';
import { markdownDescriptionToPlainText } from '@canopy/ui-shared/lib/markdown-plain-text';
import {
  parseFrontmatterAndBody,
  PipelineReadDetail,
  SkillReadDetail,
} from '@canopy/ui-app';
import {
  MarketplaceDetailPageShell,
  useResourceContext,
} from '@canopy/ui-app/capability';
import { sharedResourceProvenanceMeta } from '@canopy/ui-app/sharing/SharedResourceProvenanceMeta';
import {
  marketplaceShareLink,
  marketplaceLinkAccess,
  sharedByYouAudienceCount,
  type MarketplaceLinkAccess,
} from '@canopy/ui-app/sharing';
import type { SharedResourceProvenance } from '@canopy/ui-app/sharing/sharedResourceProvenance';
import {
  DetailEntityTypeProvider,
  DetailPageActions,
} from '@canopy/ui-shared/components';
import { useBrand } from '@/components/brand-provider';
import { OpenInAppCta } from '@/components/share/open-in-app-cta';
import { RemoteControlMarketplaceDetailBreadcrumbs } from './marketplace-detail-breadcrumbs';
import { RemoteControlDesktopAppLink } from './remote-control-desktop-app-link';
import {
  RemoteControlSharedResourceMoreMenu,
  type RemoteControlSharedResourceUnshare,
} from './remote-control-shared-unshare-action';
import { RemoteControlSharedByYou } from './remote-control-shared-by-you';
import { useRemoteControlRelatedSection } from './remote-control-customize-related';
import type { RemoteControlSharedByYouResource } from './shared-detail-unshare';
import type { SharedDetailAudience } from './shared-detail-params';

export type RemoteControlSharedDetailKind =
  | 'skill'
  | 'pipeline'
  | 'collection'
  | 'agent'
  | 'plugin'
  | 'blueprint';

export interface RemoteControlSharedResourceInstall {
  entity:
    | 'skill'
    | 'pipeline'
    | 'agent'
    | 'plugin'
    | 'workspace'
    | 'collection';
  externalId: string;
  audience: SharedDetailAudience;
  expectedPipelineContentHash?: string;
  expectedCollectionContentHash?: string;
  expectedDistributionMode?: PipelineDistributionMode;
  expectedPackageDigest?: string;
  expectedWorkspaceTemplateContentHash?: string;
}

export interface RemoteControlSharedResourceDetailPageProps {
  kind: RemoteControlSharedDetailKind;
  origin?: string;
  unshare?: RemoteControlSharedResourceUnshare;
  sharedByYou?: RemoteControlSharedByYouResource;
  name: string;
  description: string | null;
  provenance: SharedResourceProvenance;
  relatedPublisher?: string | null;
  visibilityNote: string;
  install: RemoteControlSharedResourceInstall | null;
  installNote?: string;
  showDesktopCta: boolean;
  children: ReactNode;
}

export function sharedResourceCopyTarget({
  kind,
  origin,
  install,
  sharedByYou,
  personalOrganizationId,
}: {
  kind: RemoteControlSharedDetailKind;
  origin: string | undefined;
  install: RemoteControlSharedResourceInstall | null;
  sharedByYou: RemoteControlSharedByYouResource | undefined;
  personalOrganizationId: string | null;
}): { link: string; access: MarketplaceLinkAccess } | null {
  if (!install || !isMarketplaceShareLinkKind(kind)) return null;
  const link = marketplaceShareLink(origin, kind, install.externalId);
  const access: MarketplaceLinkAccess | null = sharedByYou
    ? marketplaceLinkAccess(sharedByYou.facts, personalOrganizationId)
    : { audience: install.audience === 'TEAM' ? 'team' : 'organization' };
  return link && access ? { link, access } : null;
}

export function RemoteControlSharedResourceDetailPage({
  kind,
  origin,
  unshare,
  sharedByYou,
  name,
  description,
  provenance,
  relatedPublisher = provenance.author ?? provenance.organizationName,
  visibilityNote,
  install,
  installNote,
  showDesktopCta,
  children,
}: RemoteControlSharedResourceDetailPageProps): JSX.Element {
  const brand = useBrand();
  const { personalOrganizationId } = useResourceContext();
  const summary = markdownDescriptionToPlainText(description);
  const related = useRemoteControlRelatedSection(
    install
      ? {
          id: `${kind}:shared:${install.externalId}`,
          kind,
          categories: [],
          publisher: relatedPublisher ?? undefined,
        }
      : undefined,
  );
  const sharingInHeader = kind === 'pipeline';
  const sharing = sharedByYou && (
    <RemoteControlSharedByYou
      resource={{ ...sharedByYou, origin }}
      presentation={sharingInHeader ? 'dialog' : undefined}
    />
  );
  const audienceListedBelow =
    sharedByYou !== undefined &&
    sharedByYouAudienceCount(sharedByYou.facts, personalOrganizationId) > 0;
  return (
    <main
      className="mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8"
      data-testid={`remote-control-shared-${kind}-detail-page`}
    >
      <DetailEntityTypeProvider kind={kind}>
        <RemoteControlMarketplaceDetailBreadcrumbs kind={kind} title={name} />
        <MarketplaceDetailPageShell
          title={name}
          header={{
            ...(summary !== undefined
              ? {
                  description: (
                    <span data-testid="remote-control-shared-detail-description">
                      {summary}
                    </span>
                  ),
                }
              : {}),
            meta: [
              ...sharedResourceProvenanceMeta(
                provenance,
                'remote-control-shared-detail-audience',
                { audienceListedBelow },
              ),
              audienceListedBelow ||
              provenance.audience?.audience === 'public' ||
              !visibilityNote.trim() ? null : (
                <span
                  key="visibility"
                  role="note"
                  className="min-w-0 wrap-anywhere"
                >
                  {visibilityNote}
                </span>
              ),
            ],
          }}
          headerActions={
            isMarketplaceShareLinkKind(kind) ? (
              <>
                <RemoteControlSharedResourceMoreMenu
                  name={name}
                  unshare={unshare}
                  audienceFacts={sharedByYou?.facts}
                  origin={origin}
                  copy={sharedResourceCopyTarget({
                    kind,
                    origin,
                    install,
                    sharedByYou,
                    personalOrganizationId,
                  })}
                />
                {sharingInHeader && sharing}
              </>
            ) : undefined
          }
        >
          <DetailPageActions
            primary={
              install !== null && showDesktopCta ? (
                <OpenInAppCta
                  entity={install.entity}
                  externalId={install.externalId}
                  scheme={brand.internalName}
                  appName={brand.displayName}
                  apiNamespace={brand.web.apiNamespace}
                  audience={install.audience}
                  intent="install"
                  label="Install"
                  {...(install.expectedPipelineContentHash !== undefined
                    ? {
                        expectedPipelineContentHash:
                          install.expectedPipelineContentHash,
                        expectedDistributionMode:
                          install.expectedDistributionMode ?? 'definition_only',
                        ...(install.expectedPackageDigest !== undefined
                          ? {
                              expectedPackageDigest:
                                install.expectedPackageDigest,
                              packageVersion: 1 as const,
                            }
                          : {}),
                      }
                    : {})}
                  {...(install.expectedCollectionContentHash !== undefined
                    ? {
                        expectedCollectionContentHash:
                          install.expectedCollectionContentHash,
                        expectedDistributionMode:
                          install.expectedDistributionMode ?? 'definition_only',
                        ...(install.expectedPackageDigest !== undefined
                          ? {
                              expectedPackageDigest:
                                install.expectedPackageDigest,
                              packageVersion: PIPELINE_PACKAGE_CLIENT_VERSION,
                            }
                          : {}),
                      }
                    : {})}
                  {...(install.expectedWorkspaceTemplateContentHash !==
                  undefined
                    ? {
                        expectedWorkspaceTemplateContentHash:
                          install.expectedWorkspaceTemplateContentHash,
                      }
                    : {})}
                />
              ) : (
                <RemoteControlDesktopAppLink />
              )
            }
          />
          {install === null && installNote !== undefined && (
            <p
              className="text-s fg-secondary"
              data-testid="remote-control-shared-detail-install-note"
            >
              {installNote}
            </p>
          )}

          <div className="pt-8">{children}</div>
          {!sharingInHeader && sharing && (
            <div className="pt-8 empty:hidden">{sharing}</div>
          )}
          {related !== null && <div className="pt-8">{related}</div>}
        </MarketplaceDetailPageShell>
      </DetailEntityTypeProvider>
    </main>
  );
}

export function RemoteControlSharedSkillBody({
  name,
  rawSkill,
}: {
  name: string;
  rawSkill: string;
}): JSX.Element {
  const content = useMemo(() => parseFrontmatterAndBody(rawSkill), [rawSkill]);
  return (
    <div className="-mx-5 flex min-h-0 flex-col">
      <SkillReadDetail
        skill={{ sourceId: 'share', name }}
        hostHeader={{
          title: name,
          ...(typeof content.frontmatter.description === 'string'
            ? { description: content.frontmatter.description }
            : {}),
        }}
        content={content}
        files={[]}
        loading={false}
        error=""
        readFile={() =>
          Promise.reject(
            new Error('Supporting files are not included in shared skills.'),
          )
        }
      />
    </div>
  );
}

export function RemoteControlSharedPipelineBody({
  definition,
  truncated,
}: {
  definition: RemoteControlPipelineDefinitionViewModel | null;
  truncated: boolean;
}): JSX.Element {
  if (definition === null) {
    return (
      <p className="text-s fg-secondary">
        This workflow definition can&apos;t be displayed.
      </p>
    );
  }
  return (
    <>
      {truncated && (
        <p className="pb-3 text-s fg-secondary" role="note">
          Some jobs or steps are not shown because this workflow is very large.
        </p>
      )}
      <div className="-mx-6">
        <PipelineReadDetail definition={definition} flushTop />
      </div>
    </>
  );
}

function pluginProviderLabel(ref: ShareablePluginRef): string {
  if (ref.type === 'codex_plugin') return 'Codex';
  if (ref.type === 'claude_plugin') return 'Claude';
  return 'Claude and Codex';
}

export function RemoteControlSharedPluginBody({
  pluginRef,
  marketplaceOrigin,
}: {
  pluginRef: ShareablePluginRef;
  marketplaceOrigin: string;
}): JSX.Element {
  const facts: readonly (readonly [string, string])[] = [
    ['Type', pluginRef.type === 'skill' ? 'Skill' : 'Plugin'],
    ['Marketplace', marketplaceOrigin],
    ['Provider', pluginProviderLabel(pluginRef)],
  ];
  return (
    <SettingsRowsSection title="Details">
      <SettingsRowsGroup dataTestId="remote-control-shared-plugin-facts">
        {facts.map(([label, value]) => (
          <SettingsRowsRow
            fact
            key={label}
            label={label}
            control={<SettingsRowsValue>{value}</SettingsRowsValue>}
          />
        ))}
      </SettingsRowsGroup>
    </SettingsRowsSection>
  );
}
