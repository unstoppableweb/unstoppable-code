import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The daemon main bundle's `@canopy/brand/current` (CAN-7973): the brand
 * being built. The shared `.cache/brand/current` module follows whichever
 * brand was prepared last, so without this alias a build of every brand's
 * daemon would read one brand's canopy.json candidate names.
 */
export function coreDaemonBrandAlias(root, brandId, prepare) {
  const brandModule = join(
    root,
    '.cache',
    'brand',
    brandId,
    'desktop-brand.ts',
  );
  if (!existsSync(brandModule)) prepare(brandId);
  return { '@canopy/brand/current': brandModule };
}
