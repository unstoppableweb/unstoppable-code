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

/** The reusable types with a signed-in Marketplace detail for a shared row. */
export type RemoteControlSharedDetailKind =
  | 'skill'
  | 'pipeline'
  | 'collection'
  | 'agent'
  | 'plugin'
  | 'blueprint';

/**
 * How a team or organization share reaches the desktop app, which is where it
 * is installed. The desktop resolves the id with the member's own access, the
 * same way it opens a `/share/*` link to a team share.
 */
export interface RemoteControlSharedResourceInstall {
  entity:
    | 'skill'
    | 'pipeline'
    | 'agent'
    | 'plugin'
    | 'workspace'
    | 'collection';
  /** Shared resource id the desktop resolves. */
  externalId: string;
  audience: SharedDetailAudience;
  /** Pins a pipeline handoff to the definition rendered on this page. */
  expectedPipelineContentHash?: string;
  /** Pins a collection handoff to the snapshot rendered on this page. */
  expectedCollectionContentHash?: string;
  /**
   * How the pinned resource travels. Defaults to the definition alone, which
   * is how a team or organization pipeline is read live; a pipeline that also
   * has a public link is pinned as that snapshot, which may carry a package.
   */
  expectedDistributionMode?: PipelineDistributionMode;
  /** The pinned snapshot's package, when it travels with one. */
  expectedPackageDigest?: string;
  expectedWorkspaceTemplateContentHash?: string;
}

export interface RemoteControlSharedResourceDetailPageProps {
  kind: RemoteControlSharedDetailKind;
  origin?: string;
  /**
   * The owner's Unshare, present only when the viewer's current member
   * verdict is `canDelete === true`. It sits last in the header's ⋯ menu.
   */
  unshare?: RemoteControlSharedResourceUnshare;
  /** The owner's audiences, listed after the body (CAN-4842). */
  sharedByYou?: RemoteControlSharedByYouResource;
  name: string;
  /** Markdown, or `null` when the share has none. */
  description: string | null;
  /** Who it comes from, which organization owns it, and with whom it is shared. */
  provenance: SharedResourceProvenance;
  /** Publisher from the catalog tile when it differs from the page author. */
  relatedPublisher?: string | null;
  /** Who else can see the share. */
  visibilityNote: string;
  /** `null` for a type the desktop cannot open from a link. */
  install: RemoteControlSharedResourceInstall | null;
  /** Where to install from instead, shown when there is no handoff. */
  installNote?: string;
  /**
   * False on mobile browsers: the mobile app has no share handler, so the
   * handoff button would lead nowhere.
   */
  showDesktopCta: boolean;
  /** What the share contains. */
  children: ReactNode;
}

/** The ⋯ menu's Copy link for a share: its Marketplace link and audience. */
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

/**
 * Signed-in Marketplace detail for a team or organization share: what it is,
 * who shared it, and the way to install it on the desktop. The same frame as
 * the shared automation detail, for every other reusable type. The item
 * header (CAN-4266) carries the title, a one-line description and who it is
 * shared with; its actions are `[⋯ Unshare] [Share] [Install]`, with Get the
 * desktop app when Install is not possible here. The breadcrumb is the way
 * back, so there is no Back link.
 */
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
  // Shared by you owns the audience details when the viewer can see its row.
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
              // A public link means more than members can view it; the note
              // would contradict the Public audience, so it is left out.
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
          {/* Install is the page's primary action, beside Share at the right
            of the header; where it cannot run here, Get the desktop app. */}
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
                              // As on `/share/pipelines`: keeps the link parseable
                              // by released v1 desktop clients.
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
          {/* Related last, after every other section. */}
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
    // The read core pads itself (`px-5`) for the panel it sits in on desktop;
    // here it sits in the detail column, so the wrapper cancels that inset.
    <div className="-mx-5 flex min-h-0 flex-col">
      <SkillReadDetail
        skill={{ sourceId: 'share', name }}
        // The page's own header shows the name and description (CAN-4261).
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

/** A shared pipeline's jobs and steps, or a note when they cannot be shown. */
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

/** What a shared plugin reference points at. Nothing is copied into a share. */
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
