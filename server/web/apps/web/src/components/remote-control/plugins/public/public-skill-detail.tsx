import type { JSX } from 'react';
import Link from 'next/link';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { SkillPublisherProvenance } from '@canopy/ui-shared/components/SkillPublisherProvenance';
import { CapabilityPackageSummarySection } from '@/components/share/capability-package-summary';
import { DetailHeader } from '@canopy/ui-shared/components/DetailHeader';
import { MarketplaceTypeLabel } from '@canopy/ui-shared/components/MarketplaceTypeLabel';
import { PROFILE_PUBLIC_PATH } from '@/lib/account-api-contracts';
import { uninstallSharedSkillAction } from '@/lib/marketplace/skill-actions';
import type { MarketplaceSkillShare } from '@/lib/plugin-marketplaces/marketplace-skills';
import type { PublicSkillShareView } from '@/lib/skills/skill-service';
import { RemoteControlSharedSkillBody } from '../shared-resource-detail';
import { PUBLIC_SHARE_KIND_LABELS } from '../public-share-entries';
import { PublicShareHeaderActions } from './public-share-header-actions';
import { SharedSkillRequirements } from './shared-skill-requirements';
import { shareLanderDescription } from '@/components/share/share-lander-description';

export interface PublicSkillDetailBodyProps {
  shareId: string;
  share: Pick<
    PublicSkillShareView,
    | 'pinnedName'
    | 'pinnedDescription'
    | 'pinnedRawSkill'
    | 'pinnedDependencies'
    | 'authorUsername'
    | 'distributionMode'
    | 'package'
  >;
  /** Set for a publisher catalog skill, which carries its own provenance. */
  publisher?: MarketplaceSkillShare['publisher'];
  /**
   * Set when the page serves a member-scoped read instead of a public
   * snapshot: the owning team's or organization's name, or `null` when the
   * share reports none.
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
 * A shared skill's detail: identity, install actions, requirements, package
 * contents and SKILL.md.
 */
export function PublicSkillDetailBody({
  shareId,
  share,
  publisher,
  scopedOwnerName,
  audience,
  showDesktopCta,
  hasSavedCopy,
  brand,
}: PublicSkillDetailBodyProps): JSX.Element {
  return (
    // One column under the shared detail header, as the desktop detail
    // (CAN-4261): title, description, a quiet meta line and the actions.
    <div className="min-w-0">
      <DetailHeader
        dataTestId="public-skill-detail-header"
        title={share.pinnedName}
        description={shareLanderDescription(share.pinnedDescription, 'skill')}
        meta={[
          <MarketplaceTypeLabel
            key="type"
            kind="skill"
            label={PUBLIC_SHARE_KIND_LABELS.skill.singular}
          />,
          publisher ? (
            publisher.name
          ) : share.authorUsername ? (
            <span key="author">
              Shared by{' '}
              <Link
                href={PROFILE_PUBLIC_PATH(share.authorUsername)}
                className="fg-accent hover:underline"
              >
                @{share.authorUsername}
              </Link>
            </span>
          ) : undefined,
        ]}
        actions={
          <PublicShareHeaderActions
            entity="skill"
            externalId={shareId}
            name={share.pinnedName}
            scheme={brand.internalName}
            appName={brand.displayName}
            apiNamespace={brand.web.apiNamespace}
            audience={audience}
            showDesktopCta={showDesktopCta}
            hasSavedCopy={hasSavedCopy}
            copyValue={publisher?.rawSkill ?? share.pinnedRawSkill}
            copyLabel="Copy SKILL.md"
            {...(hasSavedCopy
              ? {
                  uninstallAction: uninstallSharedSkillAction.bind(
                    null,
                    shareId,
                  ),
                }
              : {})}
          />
        }
      />
      {scopedOwnerName !== undefined && (
        <p className="pt-3 text-s fg-secondary" role="note">
          Only members of {scopedOwnerName ?? 'this project'} can view this
          skill.
        </p>
      )}
      <div className="min-w-0">
        {publisher && (
          <div className="pt-6 flex flex-col gap-3 text-s fg-secondary">
            <SkillPublisherProvenance publisher={publisher} />
            <p>
              {publisher.wrapped
                ? `Includes supporting files from ${publisher.pluginName} so its scripts and references work together. Only this skill is installed.`
                : 'Includes this skill’s supporting files.'}{' '}
              Choose Install to add it to the desktop app, then select it in a
              chat when needed.
            </p>
          </div>
        )}
        <SharedSkillRequirements dependencies={share.pinnedDependencies} />
        {/* What installing brings besides SKILL.md. The requirements above
            stay the single list of what to connect, for every share, so this
            section lists only packaged files. */}
        {share.distributionMode === 'package' && share.package && (
          <CapabilityPackageSummarySection
            entity="skill"
            distributionMode="package"
            summary={share.package}
          />
        )}
        <div className="pt-6">
          <RemoteControlSharedSkillBody
            name={share.pinnedName}
            rawSkill={publisher?.rawSkill ?? share.pinnedRawSkill}
          />
        </div>
      </div>
    </div>
  );
}
