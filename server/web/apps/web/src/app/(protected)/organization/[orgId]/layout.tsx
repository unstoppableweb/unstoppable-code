import type { JSX, ReactNode } from 'react';
import { unstable_rethrow } from 'next/navigation';
import { SettingsRail } from '@/components/settings-nav/SettingsRail';
import { WebBillingSettingsSlotsProvider } from '@/components/billing/web-billing-settings-slots';
import { WebOrganizationSettingsSlots } from '@/components/team/web-organization-settings-slots';
import { WebOrganizationSettingsSubtabSlots } from '@/components/team/settings/web-organization-settings-subtab-slots';
import { WebSharedArtifactsHostProvider } from '@/components/settings-host/WebSharedArtifactsHostProvider';
import {
  loadOrganizationSettingsNavModel,
  loadSettingsNavViewer,
} from '@/lib/settings-nav/load-organization-settings-nav-model';
import { loadSettingsNavModel } from '@/lib/settings-nav/load-settings-nav-model';
import { loadSettingsNavScopes } from '@/lib/settings-nav/load-settings-nav-scopes';
import type { OrganizationSettingsNavModel } from '@/lib/settings-nav/types';
import { loadSharedArtifactsEnabled } from './shared-artifacts-enabled';

interface OrganizationLayoutProps {
  readonly children: ReactNode;
  readonly params: Promise<{ orgId: string }>;
}

/**
 * The web-only inline pieces the shared organization pages render: seat
 * quoting, card capture and promotion (organization slots), in-place subtab
 * URLs and the same-tab GitHub App install (subtab slots), and the billing
 * page's financial editors (billing slots). For a signed-in viewer who is
 * not a guest, a view-only shared artifact host port for the Policies card's
 * public artifacts row and list (CAN-8018).
 */
function OrganizationWebSlots({
  sharedArtifacts,
  children,
}: {
  readonly sharedArtifacts: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const slots = (
    <WebOrganizationSettingsSlots>
      <WebOrganizationSettingsSubtabSlots>
        <WebBillingSettingsSlotsProvider>
          {children}
        </WebBillingSettingsSlotsProvider>
      </WebOrganizationSettingsSubtabSlots>
    </WebOrganizationSettingsSlots>
  );
  return sharedArtifacts ? (
    <WebSharedArtifactsHostProvider>{slots}</WebSharedArtifactsHostProvider>
  ) : (
    slots
  );
}

/**
 * Publishes the settings rail, including the current organization's group,
 * for `/organization/<orgId>` and every descendant. It adds no guard of its
 * own: each page keeps its existing access, redirect, and not-found behavior.
 * An unauthorized or unreadable organization only omits the organization
 * group; the request-scoped loaders are shared with the pages, so this adds
 * no duplicate reads.
 */
export default async function OrganizationLayout({
  children,
  params,
}: OrganizationLayoutProps): Promise<JSX.Element> {
  const { orgId } = await params;
  const user = await loadSettingsNavViewer();
  if (!user)
    return (
      <OrganizationWebSlots sharedArtifacts={false}>
        {children}
      </OrganizationWebSlots>
    );

  const [common, scopes, sharedArtifacts] = await Promise.all([
    loadSettingsNavModel(user),
    loadSettingsNavScopes(),
    loadSharedArtifactsEnabled(),
  ]);
  const organization = await loadOrganizationNavOrNull(
    orgId,
    common.account.externalAgentsEnabled === true,
  );

  return (
    <OrganizationWebSlots sharedArtifacts={sharedArtifacts}>
      <SettingsRail
        model={{ ...common, ...scopes, organization }}
        scopePath={`/organization/${orgId}`}
      />
      {children}
    </OrganizationWebSlots>
  );
}

/**
 * The page owns this organization's error states. A failure here must not
 * replace them with a layout error, so the rail just omits the group.
 */
async function loadOrganizationNavOrNull(
  orgId: string,
  externalAgentsEnabled: boolean,
): Promise<OrganizationSettingsNavModel | null> {
  try {
    return await loadOrganizationSettingsNavModel(orgId, {
      externalAgentsEnabled,
    });
  } catch (error) {
    unstable_rethrow(error);
    return null;
  }
}
