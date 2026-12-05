import { ibmBobUserAgent } from '@canopy/protocol/model-gateway/ibm-bob';
import { getDefaultBrand } from '@/lib/brand';

/**
 * The client identity cloud requests present to IBM Bob, named by the brand
 * server-side calls act under (the llm-proxy forward has no request brand).
 */
export function ibmBobWebUserAgent(): string {
  return ibmBobUserAgent(`${getDefaultBrand().cliName}-web`);
}
