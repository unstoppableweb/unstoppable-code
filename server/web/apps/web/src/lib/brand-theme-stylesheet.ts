import 'server-only';

import { createHash } from 'node:crypto';
import { WEB_BRANDS } from '@canopy/brand/web';
import { buildBrandDefaultThemeCss } from '@canopy/protocol/brand';

export interface BrandThemeStylesheet {
  readonly brandId: string;
  readonly file: string;
  readonly href: string;
  readonly css: string;
  readonly byteLength: number;
}

// Build once from the finite catalog. No request state or filesystem projection
// participates in either URL selection or the response body.
const stylesheets: readonly BrandThemeStylesheet[] = Object.freeze(
  WEB_BRANDS.map((brand): BrandThemeStylesheet => {
    const css = buildBrandDefaultThemeCss(brand.theme.default);
    const bytes = Buffer.from(css, 'utf8');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const file = `${brand.id}.${digest}.css`;
    return Object.freeze({
      brandId: brand.id,
      file,
      href: `/landing/themes/${file}`,
      css,
      byteLength: bytes.length,
    });
  }),
);
const byFile = new Map(stylesheets.map((sheet) => [sheet.file, sheet]));
const byBrand = new Map(stylesheets.map((sheet) => [sheet.brandId, sheet]));

export function getBrandThemeStylesheets(): readonly BrandThemeStylesheet[] {
  return stylesheets;
}

/** Use from server rendering; the client only needs the returned URL. */
export function getBrandThemeStylesheetHref(brandId: string): string {
  const sheet = byBrand.get(brandId);
  if (!sheet) throw new Error(`Unknown stylesheet brand: ${brandId}`);
  return sheet.href;
}

/** Exact allowlist lookup: never interpret the filename as a path or brand. */
export function findBrandThemeStylesheet(
  file: string,
): BrandThemeStylesheet | undefined {
  return byFile.get(file);
}
