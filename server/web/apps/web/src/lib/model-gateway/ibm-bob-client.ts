import { ibmBobUserAgent } from '@canopy/protocol/model-gateway/ibm-bob';
import { getDefaultBrand } from '@/lib/brand';

export function ibmBobWebUserAgent(): string {
  return ibmBobUserAgent(`${getDefaultBrand().cliName}-web`);
}
