'use client';

import { useMemo, type ReactNode } from 'react';
import type {
  AnyProviderSourceFacts,
  CreditsBalanceState,
  ProviderChoiceRow,
  ProviderConnection,
} from '@canopy/app-state/provider-choice';
import {
  PROVIDER_KEY_PROVIDERS,
  type ProviderKeyProvider,
  type ProviderKeyStatus,
} from '@canopy/protocol/canopy-core';
import type { CreditsPurchaseMode } from '@canopy/app-state/billing/credits';
import {
  ProviderKeyRow,
  type ProviderChoicePresentation,
} from '@canopy/ui-app/providers';
import type { ProviderKeys } from '@canopy/ui-app/settings/model-providers/use-provider-keys';
import { CREDITS_ROW_DESCRIPTION } from '@canopy/ui-shared/components';
import { useBrandOptional } from '@/components/brand-provider';
import { BrandLogo } from '@/components/canopy-logo';
import { clearSendFundingMemo } from '@/lib/cloud-client/send-funding';
import {
  recordPaidSendAction,
  type PaidSendConnectSurface,
  type PaidSendOwnSource,
} from '@/lib/paid-send-telemetry';

/**
 * The `set-up` provider rows the web's inline choosers share (CAN-7502): the
 * first-visit "Connect your subscriptions" card and the first-run chooser
 * under the New Task composer. The person's own Claude and ChatGPT keys
 * connect in place through the shared `ProviderKeyRow`; AI Credits buys
 * through the host's purchase.
 */

export const KEY_SOURCE: Record<ProviderKeyProvider, 'claude' | 'codex'> = {
  anthropic: 'claude',
  openai: 'codex',
};

function keyConnection(keys: ProviderKeys, provider: ProviderKeyProvider) {
  if (!keys.loaded) return { kind: 'checking' } satisfies ProviderConnection;
  const status: ProviderKeyStatus = keys.statusFor(provider);
  return status.status === 'saved'
    ? ({ kind: 'ready' } satisfies ProviderConnection)
    : ({ kind: 'not-connected' } satisfies ProviderConnection);
}

/** One row per own key, in the shared key order. */
export function ownKeySourceFacts(
  keys: ProviderKeys,
): AnyProviderSourceFacts[] {
  return PROVIDER_KEY_PROVIDERS.map(
    (provider): AnyProviderSourceFacts => ({
      source: KEY_SOURCE[provider],
      connection: keyConnection(keys, provider),
      connectable: true,
      runsTargetModel: false,
    }),
  );
}

/** The personal wallet's AI Credits row. */
export function personalCreditsSourceFacts(
  balance: CreditsBalanceState,
  purchaseMode: CreditsPurchaseMode | null,
): AnyProviderSourceFacts {
  return {
    source: 'credits',
    balance,
    runsTargetModel: false,
    billingEnabled: true,
    viewer: 'signed-in',
    owner: { kind: 'personal' },
    purchaseMode: purchaseMode ?? 'unavailable',
    pending: false,
  };
}

/** How the AI Credits row reads: the brand's name and logo. */
export function useCreditsRowPresentation(): ProviderChoicePresentation {
  const brand = useBrandOptional();
  return useMemo(
    () => ({
      name: brand?.displayName ?? 'Credits',
      ...(brand !== null
        ? { icon: <BrandLogo brand={brand} size={16} aria-hidden /> }
        : {}),
      description: CREDITS_ROW_DESCRIPTION,
    }),
    [brand],
  );
}

/**
 * A key row's editor, for a provider list's `renderRow`, or `undefined` for
 * other rows. A saved key is recorded and reported through `onConnected`; a
 * removed one through `onRemoved`. Either forgets remembered funding answers,
 * which predate the change.
 */
export function renderOwnKeyRow(
  row: Pick<ProviderChoiceRow, 'source'>,
  {
    keys,
    surface,
    onConnected,
    onRemoved,
  }: {
    readonly keys: ProviderKeys;
    readonly surface: PaidSendConnectSurface;
    readonly onConnected: (source: PaidSendOwnSource) => void;
    /** The key's models leave the catalog: refetch it. */
    readonly onRemoved?: () => void;
  },
): ReactNode | undefined {
  if (row.source !== 'claude' && row.source !== 'codex') return undefined;
  const provider: ProviderKeyProvider =
    row.source === 'claude' ? 'anthropic' : 'openai';
  return (
    <ProviderKeyRow
      provider={provider}
      status={keys.loaded ? keys.statusFor(provider) : null}
      onSave={async (apiKey) => {
        const outcome = await keys.save(provider, apiKey);
        if (outcome.ok) {
          clearSendFundingMemo();
          recordPaidSendAction({
            name: 'paid_send:provider_key_saved',
            payload: { provider, surface },
          });
          onConnected(provider);
        }
        return outcome;
      }}
      onRemove={async () => {
        const outcome = await keys.remove(provider);
        if (outcome.ok) {
          clearSendFundingMemo();
          onRemoved?.();
        }
        return outcome;
      }}
    />
  );
}
