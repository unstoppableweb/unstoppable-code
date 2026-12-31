'use client';

import type { JSX } from 'react';
import { EmptyState } from '@canopy/ui-shared/components';
import { useSettingsProviderApiKeys } from '../host';
import type { SettingsPageProps } from '../pages/page-props';
import { DelegationSection } from '../delegation/DelegationPage';
import { ProviderKeysSection } from '../model-providers/AccountModelProvidersPage';
import { CLOUD_CHATS_SECTION_TEST_IDS } from './cloud-chats-sections';

export function CloudChatsPage({
  page,
}: SettingsPageProps<'account.cloud-chats'>): JSX.Element {
  const { providerKeys, delegation } = page.data;
  const keys = useSettingsProviderApiKeys() ? providerKeys : null;
  return (
    <div className="flex flex-col gap-6" data-testid="account-cloud-chats-page">
      {keys === null && !delegation ? (
        <EmptyState
          testId="account-cloud-chats-empty"
          title="Nothing to set up here"
          subtitle="Your account's cloud chat settings aren't available in this app."
        />
      ) : null}
      {keys === null ? null : (
        <div
          id="api-keys"
          className="scroll-mt-6"
          data-testid={CLOUD_CHATS_SECTION_TEST_IDS['api-keys']}
        >
          <ProviderKeysSection keys={keys.keys} />
        </div>
      )}
      {delegation ? (
        <div
          id="delegation"
          className="scroll-mt-6"
          data-testid={CLOUD_CHATS_SECTION_TEST_IDS.delegation}
        >
          <DelegationSection />
        </div>
      ) : null}
    </div>
  );
}
