import type { PlatformOperatingSystem } from '../../platform/platform-services';

/**
 * Production selection (CAN-6997), per platform. The daemon holds the Cloud
 * account on every platform: provision and disconnect require the generation
 * fence (CAN-9094), only the launching desktop's proven peer may seed it, and
 * handlers reach Cloud through the request port (`request-port.ts`).
 */
export const CLOUD_ACCOUNT_AUTHORITY_ACTIVATION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * Production selection: a boolean literal, as the route census reads it
 * (scripts/core-daemon-census/daemon-routes.mjs, activation families). It is
 * true because every platform above is selected; core-runtime reads no host
 * platform (check:platform-boundary). Turning a platform off above means
 * setting this false too, until per-platform callers pass their own OS.
 */
export const CLOUD_ACCOUNT_AUTHORITY_ACTIVATION_SELECTED: boolean = true;

/** E2E builds keep their lanes' runtime opt-in instead of production selection. */
declare const __CANOPY_E2E__: boolean | undefined;

export const CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED: boolean =
  typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
    ? process.env.CANOPY_E2E_DAEMON_CLOUD_ACCOUNT === '1'
    : CLOUD_ACCOUNT_AUTHORITY_ACTIVATION_SELECTED;
