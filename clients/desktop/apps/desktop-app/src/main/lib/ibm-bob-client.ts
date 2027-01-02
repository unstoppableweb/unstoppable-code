import { app } from 'electron';
import { BRAND } from '@canopy/brand/current';
import { ibmBobUserAgent } from '@canopy/protocol/model-gateway/ibm-bob';

export function ibmBobDesktopUserAgent(): string {
  return ibmBobUserAgent(`${BRAND.cliName}-desktop/${app.getVersion()}`);
}
