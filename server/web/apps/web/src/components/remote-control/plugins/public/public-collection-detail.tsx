import { Stack } from '@canopy/ui-shared/primitives/Stack';
import type { JSX } from 'react';
import {
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsRowsValue,
} from '@canopy/ui-shared/components/settings/SettingsRows';
import Link from 'next/link';
import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  type PublicCollectionShareSnapshot,
} from '@canopy/protocol';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { CapabilityPackageSummarySection } from '@/components/share/capability-package-summary';
import { ShareEntityHeader } from '@/components/share/marketplace/share-entity-header';
import { OpenInAppCta } from '@/components/share/open-in-app-cta';
import { SHARE_CTA_SECONDARY_CLASS } from '@/components/share/share-cta-styles';
import { SharedCollectionContents } from '@/components/share/shared-collection-contents';
import { PROFILE_PUBLIC_PATH } from '@/lib/account-api-contracts';
import { saveSharedCollectionAction } from '@/lib/marketplace/collection-actions';
import { PUBLIC_SHARE_KIND_LABELS } from '../public-share-entries';
import { SaveCollectionCta } from './save-collection-cta';
import { shareLanderDescription } from '@/components/share/share-lander-description';

export interface PublicCollectionDetailBodyProps {
  share: PublicCollectionShareSnapshot;
  /** False on mobile browsers, which have no share handler. */
  showDesktopCta: boolean;
  /**
   * Whether the viewer has an account to save a copy into. The save action
   * checks the session again; this only chooses the affordance.
   */
  canSave: boolean;
  /** Where a visitor without an account signs in, returning to this page. */
  signInHref: string;
  brand: Pick<WebBrandRuntime, 'internalName' | 'displayName' | 'web'>;
}

/**
 * A public collection's detail: its pinned contents, the install handoff and
 * Save a copy.
 */
export function PublicCollectionDetailBody({
  share,
  showDesktopCta,
  canSave,
  signInHref,
  brand,
}: PublicCollectionDetailBodyProps): JSX.Element {
  return (
    <div className="grid grid-flow-row gap-8 lg:grid-cols-[minmax(0,1fr)_18rem]">
      <div className="min-w-0 lg:order-1 lg:col-start-1">
        <ShareEntityHeader
          name={share.collection.name}
          description={shareLanderDescription(
            share.collection.description,
            'collection',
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
      </div>
      <aside
        data-testid="share-detail-aside"
        className="self-start lg:sticky lg:top-6 lg:order-2 lg:col-start-2 lg:row-span-2 flex flex-col gap-4"
      >
        <Stack gap="item">
          {showDesktopCta && (
            <OpenInAppCta
              entity="collection"
              externalId={share.externalId}
              scheme={brand.internalName}
              appName={brand.displayName}
              apiNamespace={brand.web.apiNamespace}
              expectedCollectionContentHash={share.contentHash}
              expectedDistributionMode={
                share.distributionMode ?? 'definition_only'
              }
              {...(share.distributionMode === 'package' && share.package
                ? {
                    expectedPackageDigest: share.package.digest,
                    packageVersion: PIPELINE_PACKAGE_CLIENT_VERSION,
                  }
                : {})}
            />
          )}
          {canSave ? (
            <SaveCollectionCta
              save={saveSharedCollectionAction.bind(
                null,
                share.externalId,
                share.contentHash,
                share.package?.digest ?? '',
              )}
            />
          ) : (
            <Link
              className={`${SHARE_CTA_SECONDARY_CLASS} self-start`}
              href={signInHref}
            >
              Sign in to save a copy
            </Link>
          )}
        </Stack>
        <SettingsRowsSection title="Details">
          <SettingsRowsGroup>
            <SettingsRowsRow
              fact
              label="Type"
              control={
                <SettingsRowsValue>
                  {PUBLIC_SHARE_KIND_LABELS.collection.singular}
                </SettingsRowsValue>
              }
            />
          </SettingsRowsGroup>
        </SettingsRowsSection>
      </aside>
      <div className="min-w-0 lg:order-3 lg:col-start-1">
        <SharedCollectionContents
          collection={share.collection}
          requirements={share.package?.environmentRequirements}
        />
        {/* What installing brings besides the references above. The
            setup requirements are listed with the contents, so this
            section lists only packaged files. */}
        {share.distributionMode === 'package' && share.package && (
          <CapabilityPackageSummarySection
            entity="collection"
            distributionMode="package"
            summary={share.package}
          />
        )}
      </div>
    </div>
  );
}
