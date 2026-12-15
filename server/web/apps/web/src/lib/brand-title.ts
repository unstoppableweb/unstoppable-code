import type { WebBrandRuntime } from '@canopy/protocol/brand';

/** The one brand field a title needs; client-safe brands carry it too. */
type TitleBrand = Pick<WebBrandRuntime, 'web'>;

/** Strips any trailing ` · <brand>` (or `|`, `-`, `—`) suffixes. */
export function withoutBrandTitleSuffixes(
  title: string,
  brand: TitleBrand,
): string {
  let normalized = title.trim();
  const suffixes = [' · ', ' | ', ' - ', ' — '].map(
    (separator) => `${separator}${brand.web.title}`,
  );
  let suffix = suffixes.find((candidate) => normalized.endsWith(candidate));
  while (suffix) {
    normalized = normalized.slice(0, -suffix.length).trimEnd();
    suffix = suffixes.find((candidate) => normalized.endsWith(candidate));
  }
  return normalized;
}

/**
 * Page title followed by the brand site name, as used in shared titles.
 * Client-safe, so a page that sets its own tab title composes it the same
 * way as the server's metadata.
 */
export function composeBrandTitle(title: string, brand: TitleBrand): string {
  const normalized = withoutBrandTitleSuffixes(title, brand);
  return normalized === brand.web.title
    ? normalized
    : `${normalized} · ${brand.web.title}`;
}
