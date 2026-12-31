import type { CanopyClient, CreditsHandoffClient } from '@canopy/app-core';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';

let registeredClient: CanopyClient | null = null;

export function registerHostedSettingsCanopyClient(client: CanopyClient): void {
  registeredClient = client;
}

export function registeredHostedSettingsClient(): AccountOrganizationSettingsClient | null {
  if (registeredClient?.capabilities.accountOrganizationSettings !== true)
    return null;
  return registeredClient.settings ?? null;
}

export function registeredCreditsHandoffClient(): CreditsHandoffClient | null {
  return registeredClient?.creditsHandoff ?? null;
}
