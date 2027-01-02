'use client';

import type { JSX } from 'react';
import { settingsRouteToPath } from '@canopy/protocol/settings';
import { useSettingsBrand } from '../host';
import type { SettingsPageProps } from '../pages/page-props';
import { ACCOUNT_DIGEST_OWNER } from './digest-api';
import { DigestAutoRefresh } from './digest-auto-refresh';
import { DigestList } from './digest-list';
import { DigestRequestForm } from './digest-request-form';
import { DigestRequestUnavailable } from './digest-request-unavailable';
import { isDigestWorkInFlight } from './digest-work-state';
import { Heading } from '@canopy/ui-shared/components';

export function AccountDigestsPage({
  page,
}: SettingsPageProps<'account.digests'>): JSX.Element {
  const brand = useSettingsBrand();
  const { digests, billing } = page.data;

  return (
    <div className="flex flex-col gap-4" data-testid="account-digests-page">
      {billing.status === 'ok' ? (
        <DigestRequestForm
          owner={ACCOUNT_DIGEST_OWNER}
          testIdPrefix="account"
          credits={billing.billing}
        />
      ) : (
        <DigestRequestUnavailable testIdPrefix="account" />
      )}
      <div className="pt-1 flex flex-col gap-3">
        <Heading
          level={3}
          variant="title"
          data-testid="account-digest-archive-heading"
        >
          Past digests
        </Heading>
        <DigestList
          digests={digests}
          basePath={settingsRouteToPath({ scope: 'account', page: 'digests' })}
          emptyMessage={`No digests yet. Once a period with ${brand.displayName} activity closes, your digest will appear here.`}
        />
      </div>
      <DigestAutoRefresh active={isDigestWorkInFlight(digests)} />
    </div>
  );
}
