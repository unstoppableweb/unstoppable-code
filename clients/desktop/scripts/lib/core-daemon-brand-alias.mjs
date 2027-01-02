import { existsSync } from 'node:fs';
import { join } from 'node:path';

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
