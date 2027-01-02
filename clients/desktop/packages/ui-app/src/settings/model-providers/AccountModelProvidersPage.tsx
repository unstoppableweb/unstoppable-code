'use client';

import type { JSX } from 'react';
import {
  PROVIDER_KEY_PROVIDERS,
  type ProviderKeyStatus,
} from '@canopy/protocol/canopy-core';
import { SETTINGS_CARD_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';
import { ErrorBanner, SettingsRowsGroup } from '@canopy/ui-shared/components';
import type { SettingsPageProps } from '../pages/page-props';
import { ProviderKeyRow } from '../../providers/ProviderKeyRow';
import {
  useProviderKeys,
  useSettingsProviderKeysClient,
} from './use-provider-keys';
import { ModelProvidersHeader } from './model-providers-skeleton';

export function ProviderKeysSection({
  keys,
}: {
  readonly keys: readonly ProviderKeyStatus[];
}): JSX.Element {
  const client = useSettingsProviderKeysClient();
  const { statusFor, save, remove, loadError, reread } = useProviderKeys(
    client,
    keys,
  );
  return (
    <section className={SETTINGS_CARD_CLASS} data-testid="model-providers">
      <ModelProvidersHeader />
      <ErrorBanner
        errorSource="model-providers-page"
        error={loadError?.copy}
        details={loadError?.details}
        onRetry={loadError ? reread : undefined}
      />
      <SettingsRowsGroup ariaLabel="API keys">
        {PROVIDER_KEY_PROVIDERS.map((provider) => (
          <ProviderKeyRow
            key={provider}
            provider={provider}
            status={statusFor(provider)}
            onSave={(apiKey) => save(provider, apiKey)}
            onRemove={() => remove(provider)}
          />
        ))}
      </SettingsRowsGroup>
    </section>
  );
}

export function AccountModelProvidersPage({
  page,
}: SettingsPageProps<'account.model-providers'>): JSX.Element {
  return <ProviderKeysSection keys={page.data.keys} />;
}
