'use client';

import type { JSX } from 'react';
import type { OrganizationRole } from '@canopy/protocol/settings/organization';
import { canEditOrg } from '@canopy/protocol/settings/organization-permissions';
import { SettingsLink } from '../host';
import { DigestPreferencesCard } from '../digests/digest-preferences-card';
import { digestPreferencesDescription } from '../digests/digest-format';
import {
  ORGANIZATION_DIGESTS_LINK_LABEL,
  ORGANIZATION_DIGESTS_TITLE,
} from './team-digest-copy';
import { useBootstrapOrganization } from './settings/organization-settings-viewer';

interface TeamDigestSettingsSectionProps {
  orgId: string;
  viewerRole: OrganizationRole;
}

export function TeamDigestSettingsSection({
  orgId,
  viewerRole,
}: TeamDigestSettingsSectionProps): JSX.Element | null {
  const digestsEnabled = useBootstrapOrganization(orgId)?.digestsEnabled;
  if (!canEditOrg(viewerRole)) {
    return null;
  }

  return (
    <DigestPreferencesCard
      owner={{ kind: 'organization', organizationId: orgId }}
      title={ORGANIZATION_DIGESTS_TITLE}
      description={digestPreferencesDescription({ kind: 'organization' })}
      testIdPrefix="team"
      knownAvailable={digestsEnabled === true}
      footer={
        <SettingsLink
          href={`/organization/${orgId}/digests`}
          data-testid="team-view-digests-link"
          className="text-s font-medium fg-accent hover:underline"
        >
          {ORGANIZATION_DIGESTS_LINK_LABEL}
        </SettingsLink>
      }
    />
  );
}
