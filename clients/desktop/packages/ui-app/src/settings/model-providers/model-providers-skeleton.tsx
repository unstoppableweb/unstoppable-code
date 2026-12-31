'use client';

import type { JSX } from 'react';
import type {
  ProviderKeyProvider,
  ProviderKeyStatus,
} from '@canopy/protocol/canopy-core';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_SUBTITLE_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import {
  Heading,
  SettingsRowsGroup,
  Skeleton,
} from '@canopy/ui-shared/components';
import { ProviderKeyRow } from '../../providers/ProviderKeyRow';

/** The API keys card's heading and what it is for, loaded or not. */
export function ModelProvidersHeader(): JSX.Element {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Heading level={2} variant="section">
        API keys
      </Heading>
      {/* Says who bills the model; compute funding is flag-dependent, so
          this sentence makes no claim about AI Credits. */}
      <p className={SETTINGS_CARD_SUBTITLE_CLASS}>
        Cloud chats can run on your own Claude or ChatGPT API key. Your provider
        bills you for those models.
      </p>
    </div>
  );
}

/** `PROVIDER_KEY_PROVIDERS`, the one row per provider the page lists. */
const SAMPLE_PROVIDERS: readonly ProviderKeyProvider[] = [
  'anthropic',
  'openai',
];

function sampleStatus(provider: ProviderKeyProvider): ProviderKeyStatus {
  return {
    provider,
    status: 'none',
    keyHint: null,
    modelCount: 0,
    modelsListed: false,
    savedAt: null,
    revision: 0,
  };
}

const sampleOutcome = (): Promise<{ readonly ok: true }> =>
  Promise.resolve({ ok: true });

/**
 * `/account/model-providers` before its page data arrives: the card's
 * heading as itself over its two provider rows, each with no key saved.
 */
export function accountModelProvidersLoadingBody(): JSX.Element {
  return (
    <section className={SETTINGS_CARD_CLASS}>
      <ModelProvidersHeader />
      <Skeleton loading label="Loading API keys">
        <SettingsRowsGroup>
          {SAMPLE_PROVIDERS.map((provider) => (
            <ProviderKeyRow
              key={provider}
              provider={provider}
              status={sampleStatus(provider)}
              onSave={sampleOutcome}
              onRemove={sampleOutcome}
            />
          ))}
        </SettingsRowsGroup>
      </Skeleton>
    </section>
  );
}
