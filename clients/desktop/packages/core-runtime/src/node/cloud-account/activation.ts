import type { PlatformOperatingSystem } from '../../platform/platform-services';

export const CLOUD_ACCOUNT_AUTHORITY_ACTIVATION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const CLOUD_ACCOUNT_AUTHORITY_ACTIVATION_SELECTED: boolean = true;

declare const __CANOPY_E2E__: boolean | undefined;

export const CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED: boolean =
  typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
    ? process.env.CANOPY_E2E_DAEMON_CLOUD_ACCOUNT === '1'
    : CLOUD_ACCOUNT_AUTHORITY_ACTIVATION_SELECTED;
