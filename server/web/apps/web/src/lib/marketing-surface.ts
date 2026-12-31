import type {
  BrandSourceRepository,
  BrandWebMarketing,
  WebBrandRuntime,
} from '@canopy/protocol/brand';
import { parseGitHubRepositoryUrl } from '@canopy/protocol/settings/github-repository-url';

export type MarketingSurfaceBrand = WebBrandRuntime & {
  web: WebBrandRuntime['web'] & { marketing: BrandWebMarketing };
};

export function hasMarketingSurface<
  TBrand extends { web: { marketing?: BrandWebMarketing } },
>(
  brand: TBrand,
): brand is TBrand & {
  web: TBrand['web'] & { marketing: BrandWebMarketing };
} {
  return brand.web.marketing !== undefined;
}

export function sourceRepositoryFor(
  brand: { web: { marketing?: BrandWebMarketing } } | null | undefined,
): BrandSourceRepository | null {
  return brand?.web.marketing?.sourceRepository ?? null;
}

export function githubStarRepositoryFor(
  brand: { web: { marketing?: BrandWebMarketing } } | null | undefined,
): BrandSourceRepository | null {
  const repository = sourceRepositoryFor(brand);
  if (repository === null) return null;
  return parseGitHubRepositoryUrl(repository.url).ok ? repository : null;
}

export function licenseUrlFor(spdx: string): string {
  return `https://spdx.org/licenses/${spdx}.html`;
}

export interface SourceRepositoryCheckout {
  command: string;
  directory: string;
}

export function sourceRepositoryCheckoutFor(
  url: string,
): SourceRepositoryCheckout {
  const parsed = new URL(url);
  const repositoryPath = parsed.pathname
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  const directory = repositoryPath.split('/').pop() ?? repositoryPath;
  const command =
    parsed.host === 'github.com'
      ? `gh repo fork ${repositoryPath} --clone`
      : `git clone ${url}`;
  return { command, directory };
}
