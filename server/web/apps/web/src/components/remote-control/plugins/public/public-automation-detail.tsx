import type { JSX } from 'react';
import { Stack } from '@canopy/ui-shared/primitives/Stack';
import Link from 'next/link';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import type { SharedAutomationDocument } from '@canopy/protocol/automations';
import { AutomationDefinitionSummary } from '@canopy/ui-shared/components/AutomationDefinitionSummary';
import { DescriptionMarkdown } from '@canopy/ui-shared/components/DescriptionMarkdown';
import { shareLanderDescription } from '@/components/share/share-lander-description';
import { CapabilityPackageSummarySection } from '@/components/share/capability-package-summary';
import { OpenInAppCta } from '@/components/share/open-in-app-cta';
import {
  shareInstallEntityNoun,
  shareInstallTypeLabel,
} from '@canopy/ui-app/sharing/share-install-copy';
import { PROFILE_PUBLIC_PATH } from '@/lib/account-api-contracts';
import type { getPublicAutomationShare } from '@/lib/automations/automation-service';

type PublicAutomationShare = NonNullable<
  Awaited<ReturnType<typeof getPublicAutomationShare>>
>;

export interface PublicAutomationDetailBodyProps {
  /** The id the page was opened with: a public share row or a scoped entity. */
  shareId: string;
  automation: SharedAutomationDocument;
  /** Pins the handoff to the document rendered on this page. */
  contentHash: string;
  distributionMode: PublicAutomationShare['distributionMode'] | undefined;
  capabilityPackage: PublicAutomationShare['package'] | undefined;
  authorUsername: string | null;
  /**
   * Set when the page serves a member-scoped read instead of a public
   * snapshot: the owner's name, or `null` when the share reports none.
   */
  scopedOwnerName?: string | null;
  audience: 'PUBLIC' | 'TEAM' | 'ORGANIZATION';
  /** False on mobile browsers, which have no share handler. */
  showDesktopCta: boolean;
  /** The page's own heading level for the automation name. */
  titleAs?: 'h1' | 'h2';
  brand: Pick<WebBrandRuntime, 'internalName' | 'displayName' | 'web'>;
}

/**
 * A shared automation's detail: what it does, what it needs, and the install
 * handoff pinned to the document on the page.
 */
export function PublicAutomationDetailBody({
  shareId,
  automation,
  contentHash,
  distributionMode,
  capabilityPackage,
  authorUsername,
  scopedOwnerName,
  audience,
  showDesktopCta,
  titleAs: Title = 'h1',
  brand,
}: PublicAutomationDetailBodyProps): JSX.Element {
  // A definition-only share installs without its dependencies, so its warning
  // sits immediately next to the install action; the packaged disclosure
  // follows the definition summary.
  const definitionOnly = distributionMode === 'definition_only';
  return (
    <article className="flex flex-col gap-8">
      <div className="flex flex-col gap-6">
        <div className="flex flex-col gap-3">
          <Stack gap="inline">
            <p className="text-xs font-medium fg-secondary">
              {shareInstallTypeLabel('automation')}
            </p>
            <Title
              id="plugin-detail-title"
              className="text-3xl font-semibold sm:text-4xl"
            >
              {automation.name}
            </Title>
          </Stack>
          <DescriptionMarkdown size="base" dataTestId="share-description">
            {shareLanderDescription(automation.description, 'automation')}
          </DescriptionMarkdown>
          {authorUsername && (
            <p className="text-s fg-secondary">
              Shared by{' '}
              <Link
                href={PROFILE_PUBLIC_PATH(authorUsername)}
                className="fg-accent hover:underline"
              >
                @{authorUsername}
              </Link>
            </p>
          )}
          {scopedOwnerName !== undefined && (
            <p className="text-s fg-secondary" role="note">
              {`Only members of ${scopedOwnerName ?? 'this project'} can view this ${shareInstallEntityNoun('automation')}.`}
            </p>
          )}
        </div>
        <div
          className="flex flex-col gap-6 empty:hidden"
          data-testid="automation-share-install-area"
        >
          {definitionOnly && (
            <CapabilityPackageSummarySection
              entity="automation"
              distributionMode="definition_only"
            />
          )}
          {showDesktopCta && (
            <div>
              <OpenInAppCta
                entity="automation"
                externalId={shareId}
                scheme={brand.internalName}
                appName={brand.displayName}
                apiNamespace={brand.web.apiNamespace}
                audience={audience}
                intent="install"
                // Plain `Install`, matching the skill, pipeline, plugin, and
                // blueprint landers. Stated explicitly rather than leaning on
                // the component default, the way the sibling landers do.
                label="Install"
                // Pin exactly the snapshot rendered on this page. A republish
                // between review and install is rejected rather than followed.
                expectedAutomationContentHash={contentHash}
              />
            </div>
          )}
        </div>
      </div>
      <div>
        <AutomationDefinitionSummary
          automation={automation}
          distributionMode={distributionMode}
        />
        {distributionMode === 'package' && (
          <CapabilityPackageSummarySection
            entity="automation"
            distributionMode="package"
            summary={capabilityPackage}
          />
        )}
      </div>
    </article>
  );
}
