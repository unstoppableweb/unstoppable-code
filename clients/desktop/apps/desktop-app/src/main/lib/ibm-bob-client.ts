import { app } from 'electron';
import { BRAND } from '@canopy/brand/current';
import { ibmBobUserAgent } from '@canopy/protocol/model-gateway/ibm-bob';

/** The client identity this desktop presents to IBM Bob, named by its brand. */
export function ibmBobDesktopUserAgent(): string {
  return ibmBobUserAgent(`${BRAND.cliName}-desktop/${app.getVersion()}`);
}
