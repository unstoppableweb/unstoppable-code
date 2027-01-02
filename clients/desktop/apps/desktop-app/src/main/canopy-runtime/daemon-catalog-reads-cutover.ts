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
