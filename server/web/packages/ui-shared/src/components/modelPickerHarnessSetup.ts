import { getModelCatalogProviderLabel } from '@canopy/protocol/models';

export type ModelPickerManagedHarness =
  | 'antigravity'
  | 'cursor'
  | 'copilot'
  | 'opencode';

export type ModelPickerHarnessSetupState =
  | 'unsupported_host'
  | 'not_installed'
  | 'disabled'
  | 'signed_out'
  | 'unavailable';

export type ModelPickerHarnessHost =
  | { readonly kind: 'paired' }
  | { readonly kind: 'local'; readonly platformName?: string };

export function modelPickerHarnessSetupReason(
  harness: ModelPickerManagedHarness,
  state: ModelPickerHarnessSetupState,
  host: ModelPickerHarnessHost,
): string {
  const label = getModelCatalogProviderLabel(harness);
  const there = host.kind === 'paired' ? ' on the paired computer' : '';
  switch (state) {
    case 'unsupported_host':
      return host.kind === 'paired'
        ? `${label} isn't available for the paired computer's operating system yet.`
        : `${label} isn't available on ${host.platformName ?? 'this operating system'} yet.`;
    case 'not_installed':
      return harness === 'antigravity'
        ? `Install the Antigravity CLI in Settings${there}.`
        : `Connect ${label} in Settings${there}.`;
    case 'disabled':
      return harness === 'antigravity'
        ? `Turn on Antigravity in Settings${there}.`
        : `Connect ${label} in Settings${there}.`;
    case 'signed_out':
      return `Log in to ${label}${there}.`;
    case 'unavailable':
      return harness === 'antigravity'
        ? `Check Antigravity in Settings${there} and refresh models.`
        : `Connect ${label}${there} to use it here.`;
  }
}

export function modelPickerPlatformName(platform: string): string | undefined {
  if (platform === 'darwin') return 'macOS';
  if (platform === 'win32') return 'Windows';
  if (platform === 'linux') return 'Linux';
  return undefined;
}
