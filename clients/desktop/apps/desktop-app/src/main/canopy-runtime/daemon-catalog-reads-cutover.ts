/**
 * Lane 7 slice 7.7 (CAN-9913, CAN-9057): registers the catalog domain in the
 * Lane 7 seam. The gate is `DAEMON_CATALOG_SOURCE_PLATFORMS` — the same map
 * `daemon-catalog-source-route.ts` uses. Importing this module activates the
 * registration as a side-effect.
 *
 * Keep this file's scope narrow: selection gate + gateway construction only.
 */

import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  DAEMON_CATALOG_SOURCE_PLATFORMS,
  createCatalogSourceDaemonRoute,
  type CatalogSourceDaemonRoute,
} from '../lib/daemon-catalog-source-route';
import {
  registerDaemonDomainCutover,
  DAEMON_DOMAIN_IDS,
} from './electron-daemon-runtime-client';

/**
 * Returns the daemon-backed catalog source route gateway when the platform
 * serves `core.catalog.source.list` from the daemon (macOS, Linux), or `null`
 * on Windows / unsupported platforms.
 */
function catalogDomainFactory(): CatalogSourceDaemonRoute | null {
  let platform: ReturnType<typeof hostPlatformOperatingSystem>;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
    return null;
  }
  if (!DAEMON_CATALOG_SOURCE_PLATFORMS[platform]) return null;
  return createCatalogSourceDaemonRoute();
}

registerDaemonDomainCutover<CatalogSourceDaemonRoute>(
  DAEMON_DOMAIN_IDS.catalog,
  catalogDomainFactory,
);

export type { CatalogSourceDaemonRoute };
