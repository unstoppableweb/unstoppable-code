import { getModelCatalogProviderLabel } from '@canopy/protocol/models';

export type HelperNoBillingSourceProvider = 'claude' | 'codex';

export function helperNoBillingSourceMessage(
  provider: HelperNoBillingSourceProvider,
): string {
  const providerLabel = getModelCatalogProviderLabel(provider);
  return `You're signed out of ${providerLabel}. Reconnect it, or choose another provider.`;
}
