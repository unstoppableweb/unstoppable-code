import type {
  BrandSourceRepository,
  BrandWebMarketing,
  WebBrandRuntime,
} from '@canopy/protocol/brand';
import { parseGitHubRepositoryUrl } from '@canopy/protocol/settings/github-repository-url';

/**
 * Label of the footer link the marketing chrome appends to the `Connect`
 * group when a brand declares `sourceRepository`. The footer keys links by
 * label, so `scripts/brand/load-brand.mjs` rejects a social link with this
 * label (its own `SOURCE_CODE_FOOTER_LABEL`); keep the two literals in sync.
 */
export const SOURCE_CODE_FOOTER_LABEL = 'Source code';

/** A brand view narrowed to one that declares a marketing surface. */
export type MarketingSurfaceBrand = WebBrandRuntime & {
  web: WebBrandRuntime['web'] & { marketing: BrandWebMarketing };
};

/**
 * Capability check for the brand-owned marketing *chrome*.
 *
 * This answers exactly one question: does the brand declare the marketing
 * destinations (`web.marketing`) that the public header, footer, and
 * marketing-styled auth/checkout chrome need? Brands opt in by declaring
 * `web.marketing` in their brand pack, so shared components branch on the
 * capability instead of on a brand id. This module is deliberately free of
 * server-only imports (`@/lib/brand` reaches for `next/headers`) so client
 * components can branch on the same predicate.
 *
 * It does **not** imply that a brand owns marketing *copy*. Every page that
 * renders the marketing content corpus (the `/code`, `/work`, and product
 * landings) must additionally require `getMarketingContent(brand.id)`, which
 * `requireMarketingBrandForCurrentRequest()` in `@/lib/unstoppable-marketing-brand`
 * does, so a brand that opts into the chrome never inherits another brand's copy.
 */
export function hasMarketingSurface<
  TBrand extends { web: { marketing?: BrandWebMarketing } },
>(
  brand: TBrand,
): brand is TBrand & {
  web: TBrand['web'] & { marketing: BrandWebMarketing };
} {
  return brand.web.marketing !== undefined;
}

/**
 * The public client source repository a brand declares, or `null` when the
 * brand has no marketing block, does not declare one, or is itself absent.
 * Accepts `null` so `useBrandOptional()` callers need no guard. Every
 * open-source marketing surface is gated on this returning a value.
 */
export function sourceRepositoryFor(
  brand: { web: { marketing?: BrandWebMarketing } } | null | undefined,
): BrandSourceRepository | null {
  return brand?.web.marketing?.sourceRepository ?? null;
}

/**
 * The brand's source repository when it is a github.com repository the
 * GitHub star prompt (CAN-5604) can point at, else `null`. The prompt never
 * counts or shows without one.
 */
export function githubStarRepositoryFor(
  brand: { web: { marketing?: BrandWebMarketing } } | null | undefined,
): BrandSourceRepository | null {
  const repository = sourceRepositoryFor(brand);
  if (repository === null) return null;
  return parseGitHubRepositoryUrl(repository.url).ok ? repository : null;
}

/**
 * Canonical SPDX license page for a license identifier. The brand loader
 * restricts identifiers to SPDX characters, so the result is always a
 * well-formed URL.
 */
export function licenseUrlFor(spdx: string): string {
  return `https://spdx.org/licenses/${spdx}.html`;
}

/** Shell commands that fork or clone a source repository. */
export interface SourceRepositoryCheckout {
  /** First command: `gh repo fork <owner/repo> --clone` on GitHub, else `git clone <url>`. */
  command: string;
  /** Directory the checkout lands in, i.e. the repository name. */
  directory: string;
}

/**
 * Derive the fork/clone command and checkout directory from a repository URL.
 * The repository path is read from the URL with the leading slash, a trailing
 * slash, and a `.git` suffix stripped, so no slug is ever hard-coded. Only
 * `github.com` gets the `gh repo fork` form; any other host falls back to a
 * plain `git clone`.
 */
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
