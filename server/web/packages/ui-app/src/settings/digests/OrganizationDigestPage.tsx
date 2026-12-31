'use client';

import type { JSX } from 'react';
import { settingsRouteToPath } from '@canopy/protocol/settings';
import { SettingsPageColumn } from '../layout/SettingsPageColumn';
import type { SettingsPageProps } from '../pages/page-props';
import { DigestDetailHeader } from './digest-detail-header';
import { DigestDetailNavigation } from './digest-detail-navigation';
import { DigestReport } from './digest-report';

function organizationDigestPath(
  organizationId: string,
  digestId: string | null,
): string | null {
  return digestId === null
    ? null
    : settingsRouteToPath({
        scope: 'organization',
        organizationId,
        page: 'digests',
        digestId,
      });
}

export function OrganizationDigestPage({
  page,
}: SettingsPageProps<'organization.digest'>): JSX.Element {
  const { organization, canEdit, report } = page.data;
  const organizationId = organization.id;

  if (report === null) {
    return <SettingsPageColumn as="main">{null}</SettingsPageColumn>;
  }
  const { digest, neighbors, share } = report;

  return (
    <SettingsPageColumn as="main">
      <div className="flex w-full max-w-3xl flex-col gap-4">
        <DigestDetailHeader
          key={digest.externalId}
          backHref={settingsRouteToPath({
            scope: 'organization',
            organizationId,
            page: 'digests',
          })}
          share={
            share
              ? {
                  owner: { kind: 'organization', organizationId },
                  digestId: digest.externalId,
                  initialSharePath: share.sharePath,
                  initialSharingEnabled: share.sharingEnabled,
                }
              : null
          }
        />
        <DigestReport
          digest={digest}
          linkPolicy="interactive"
          orgId={organizationId}
        />
        <DigestDetailNavigation
          olderHref={organizationDigestPath(organizationId, neighbors.olderId)}
          newerHref={organizationDigestPath(organizationId, neighbors.newerId)}
          settingsHref={
            canEdit
              ? settingsRouteToPath({
                  scope: 'organization',
                  organizationId,
                  page: 'settings',
                })
              : null
          }
        />
      </div>
    </SettingsPageColumn>
  );
}
