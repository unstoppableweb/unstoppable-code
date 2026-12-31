import { BRAND } from '@canopy/brand/current';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { DesktopBrandRuntime } from '@canopy/protocol/brand';
import type { App } from 'electron';
import { getRuntimeAppName } from './app-identity';

export function linuxDesktopEntryId(
  brand: Pick<DesktopBrandRuntime, 'cliName'> = BRAND,
): string {
  return `${brand.cliName}-desktop.desktop`;
}

export function configureLinuxDesktopIdentity(
  app: Pick<App, 'setName'>,
  brand: Pick<DesktopBrandRuntime, 'displayName' | 'cliName'> = BRAND,
): void {
  if (hostOperatingSystem() !== 'linux') return;
  app.setName(getRuntimeAppName(brand.displayName));
  process.env.CHROME_DESKTOP = linuxDesktopEntryId(brand);
}
