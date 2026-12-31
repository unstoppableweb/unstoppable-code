import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import { registeredHostedSettingsClient } from '@/client/hosted-settings-client-registry';
import { useNavigationStore } from '@/stores/navigationStore';
import { useRemoteControlStore } from '@/stores/remoteControlStore';
import { resolveHostedSettingsHref } from './hosted-settings-location';

export function useHostedSettingsClient(): AccountOrganizationSettingsClient | null {
  const localWindow = useRemoteControlStore(
    (store) => store.context.mode === 'local',
  );
  return localWindow ? capableSettingsClient() : null;
}

function capableSettingsClient(): AccountOrganizationSettingsClient | null {
  return registeredHostedSettingsClient();
}

export function hostedSettingsOpenable(): boolean {
  return (
    useRemoteControlStore.getState().context.mode === 'local' &&
    capableSettingsClient() !== null
  );
}

export function useHostedSettingsAvailable(): boolean {
  return useHostedSettingsClient() !== null;
}

export function openHostedSettingsPath(
  path: string,
  options: { readonly replace?: boolean } = {},
): boolean {
  const target = resolveHostedSettingsHref(path, '', '/');
  if (target.kind !== 'settings') return false;
  const { route, search, hash } = target.location;
  useNavigationStore.getState().openAccountOrganizationSettings(route, {
    search,
    hash,
    ...(options.replace === true ? { replace: true } : {}),
  });
  return true;
}
