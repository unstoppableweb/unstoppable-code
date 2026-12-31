import type { WebBrandRuntime } from '@canopy/protocol/brand';

type TitleBrand = Pick<WebBrandRuntime, 'web'>;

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

export function composeBrandTitle(title: string, brand: TitleBrand): string {
  const normalized = withoutBrandTitleSuffixes(title, brand);
  return normalized === brand.web.title
    ? normalized
    : `${normalized} · ${brand.web.title}`;
}
