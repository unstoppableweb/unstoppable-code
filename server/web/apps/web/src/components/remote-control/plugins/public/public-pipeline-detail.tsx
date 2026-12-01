import { Stack } from '@canopy/ui-shared/primitives/Stack';
import type { JSX } from 'react';
import {
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsRowsValue,
} from '@canopy/ui-shared/components/settings/SettingsRows';
import Link from 'next/link';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { CapabilityPackageSummarySection } from '@/components/share/capability-package-summary';
import { InstalledShareMenu } from '@/components/share/installed-share-menu';
import { ShareEntityHeader } from '@/components/share/marketplace/share-entity-header';
import { OpenInAppCta } from '@/components/share/open-in-app-cta';
import { PROFILE_PUBLIC_PATH } from '@/lib/account-api-contracts';
import { uninstallSharedPipelineAction } from '@/lib/marketplace/pipeline-actions';
import type { PublicPipelineDefinition } from '@/lib/pipelines/pipeline-parser';
import type { PublicPipelineShareView } from '@/lib/pipelines/pipeline-service';
import { PUBLIC_SHARE_KIND_LABELS } from '../public-share-entries';
import { PipelineReadDetailView } from './pipeline-read-detail-view';
import { shareLanderDescription } from '@/components/share/share-lander-description';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

export interface PublicPipelineDetailBodyProps {
  shareId: string;
  share: Pick<
    PublicPipelineShareView,
    | 'pinnedName'
    | 'pinnedDescription'
    | 'pinnedContentHash'
    | 'distributionMode'
    | 'package'
    | 'authorUsername'
  >;
  /** The parsed definition, or `null` when the content cannot be displayed. */
  projection: PublicPipelineDefinition | null;
  /**
   * Set when the page serves a member-scoped read instead of a public
   * snapshot: the owner's name, or `null` when the share reports none.
   */
  scopedOwnerName?: string | null;
  audience: 'PUBLIC' | 'TEAM' | 'ORGANIZATION';
  /** False on mobile browsers, which have no share handler. */
  showDesktopCta: boolean;
  /** The signed-in account already saved this pinned version. */
  hasSavedCopy: boolean;
  brand: Pick<WebBrandRuntime, 'internalName' | 'displayName' | 'web'>;
}

/**
 * A shared pipeline's detail: identity, the install action pinned to the
 * snapshot on the page, its definition and package contents.
 */
export function PublicPipelineDetailBody({
  shareId,
  share,
  projection,
  scopedOwnerName,
  audience,
  showDesktopCta,
  hasSavedCopy,
  brand,
}: PublicPipelineDetailBodyProps): JSX.Element {
  const ctaRow = showDesktopCta ? (
    <div className="flex flex-col items-start gap-3">
      <OpenInAppCta
        entity="pipeline"
        externalId={shareId}
        scheme={brand.internalName}
        appName={brand.displayName}
        apiNamespace={brand.web.apiNamespace}
        audience={audience}
        label={hasSavedCopy ? 'Try now' : 'Install'}
        intent={hasSavedCopy ? 'try' : 'install'}
        // Pin exactly the snapshot rendered on this page. A republish
        // between review and install is rejected rather than followed.
        expectedPipelineContentHash={share.pinnedContentHash}
        expectedDistributionMode={share.distributionMode}
        {...(share.distributionMode === 'package' && share.package
          ? {
              expectedPackageDigest: share.package.digest,
              // Keep the link parseable by released v1 desktop clients. The
              // HTTP capability header gates publisherNotes and returns 426.
              packageVersion: 1 as const,
            }
          : {})}
      />
      {hasSavedCopy && (
        <InstalledShareMenu
          entity="pipeline"
          externalId={shareId}
          scheme={brand.internalName}
          uninstallAction={uninstallSharedPipelineAction.bind(null, shareId)}
        />
      )}
    </div>
  ) : null;
  // A definition-only share installs without its dependencies, so its warning
  // must sit immediately next to the install action rather than in the shell
  // header where the action would be read without it. Packaged shares place
  // their actions in the aside.
  const definitionOnly = share.distributionMode === 'definition_only';

  return (
    <div className="grid grid-flow-row gap-8 lg:grid-cols-[minmax(0,1fr)_18rem]">
      <div className="min-w-0 lg:order-1 lg:col-start-1">
        <ShareEntityHeader
          name={share.pinnedName}
          description={shareLanderDescription(
            share.pinnedDescription,
            'pipeline',
          )}
          meta={
            share.authorUsername ? (
              <>
                Shared by{' '}
                <Link
                  href={PROFILE_PUBLIC_PATH(share.authorUsername)}
                  className="fg-accent hover:underline"
                >
                  @{share.authorUsername}
                </Link>
              </>
            ) : undefined
          }
        />
        {scopedOwnerName !== undefined && (
          <p className="pt-3 text-s fg-secondary" role="note">
            Only members of {scopedOwnerName ?? 'this project'} can view this
            workflow.
          </p>
        )}
        {definitionOnly && (
          <Stack gap="group" data-testid="pipeline-share-install-area">
            <CapabilityPackageSummarySection
              entity="pipeline"
              distributionMode={share.distributionMode}
              summary={share.package}
            />
            {ctaRow && <div>{ctaRow}</div>}
          </Stack>
        )}
      </div>
      <aside
        data-testid="share-detail-aside"
        className="self-start lg:sticky lg:top-[calc(var(--public-header-offset,0px)+1.5rem)] lg:order-2 lg:col-start-2 lg:row-span-2"
      >
        {!definitionOnly && ctaRow}
        <div className={!definitionOnly && ctaRow ? 'pt-6' : undefined}>
          <SettingsRowsSection title="Details">
            <SettingsRowsGroup>
              <SettingsRowsRow
                fact
                label="Type"
                control={
                  <SettingsRowsValue>
                    {PUBLIC_SHARE_KIND_LABELS.pipeline.singular}
                  </SettingsRowsValue>
                }
              />
              <SettingsRowsRow
                fact
                label="Distribution"
                control={
                  <SettingsRowsValue>
                    {definitionOnly ? 'Definition only' : 'Package'}
                  </SettingsRowsValue>
                }
              />
            </SettingsRowsGroup>
          </SettingsRowsSection>
        </div>
      </aside>
      <div className="min-w-0 lg:order-3 lg:col-start-1">
        <section aria-labelledby="pipeline-steps-heading">
          <Heading
            level={2}
            variant="section"
            id="pipeline-steps-heading"
            className="sr-only"
          >
            Workflow definition
          </Heading>
          {projection ? (
            <>
              {projection.truncated && (
                <p className="pt-3 text-s fg-secondary" role="note">
                  Some jobs or steps are not shown because this workflow is very
                  large.
                </p>
              )}
              <div className="-mx-6">
                <PipelineReadDetailView definition={projection.definition} />
              </div>
            </>
          ) : (
            <p className="pt-3 text-s fg-secondary">
              This workflow definition can&apos;t be displayed.
            </p>
          )}
        </section>
        {/* Packaged dependency and setup metadata is secondary to the pipeline
      itself, so it follows the complete projection as a compact row. */}
        {share.distributionMode === 'package' && (
          <CapabilityPackageSummarySection
            entity="pipeline"
            distributionMode={share.distributionMode}
            summary={share.package}
          />
        )}
      </div>
    </div>
  );
}
