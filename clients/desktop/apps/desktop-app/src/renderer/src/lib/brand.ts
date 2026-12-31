/**
 * Renderer-side brand helper.
 *
 * Centralizes access to the desktop brand runtime so visible UI copy never
 * hard-codes "Canopy". Components either import `brand` directly for richer
 * access (e.g. SVG assets, `web.title`, `serverDisplayName`) or use the
 * short-hand `brandText` accessors and `formatBrandText` for token-style
 * substitutions.
 *
 * Rule (per frontend plan): avoid string assembly for full sentences when
 * platform-specific text needs grammar; use full-sentence functions instead
 * of token templating for those cases.
 */
import { BRAND } from '@canopy/brand/current';
import type {
  BrandSourceRepository,
  BrandWebMobileApps,
  DesktopBrandRuntime,
} from '@canopy/protocol/brand';
import { parseGitHubRepositoryUrl } from '@canopy/protocol/settings/github-repository-url';

export const brand: DesktopBrandRuntime = BRAND;

/**
 * The current brand's mobile app store listings, or `null` when there is
 * nothing to promote.
 *
 * Returns `null` for both "not declared" and "declared but both URLs absent".
 * The brand validator rejects the latter, but both fields are optional on the
 * runtime type, so TypeScript cannot narrow it away at the call sites.
 *
 * A function rather than a `brandText` getter: `brandText` is scalar-only by
 * design.
 *
 * **The brand is baked at build time** (`CANOPY_BRAND` → `brand:prepare`), and
 * `brands/canopy/brand.json` declares no `mobileApps` — only `unstoppable-code`
 * does. So under the default brand every mobile-app CTA correctly renders
 * nothing, in local dev and in the default E2E build alike. That is expected,
 * not a bug in the component.
 */
export function getBrandMobileApps(): BrandWebMobileApps | null {
  // Read through the `DesktopBrandRuntime`-annotated alias, not `BRAND`: the
  // generated per-brand module infers a narrow `web` shape that omits
  // `mobileApps` entirely for brands that do not declare it.
  const mobileApps = brand.web.mobileApps;
  if (!mobileApps) {
    return null;
  }
  if (!mobileApps.appStoreUrl && !mobileApps.playStoreUrl) {
    return null;
  }
  return mobileApps;
}

/**
 * Path of the web short link that sends a phone to its own store (iPhone and
 * iPad to the App Store, Android to Google Play, anything else to the
 * download page). Served by `apps/web/src/lib/mobile/store-short-links.ts`
 * (`PHONE_APP_SHORT_LINK_PATH`), which `next.config.ts` loads without
 * workspace packages, so the path is restated here.
 */
const PHONE_APP_SHORT_LINK_PATH = '/app';

/**
 * The one link a QR code for both phones carries: the brand marketing site's
 * `/app` short link, or `null` when the brand lists no mobile app or has no
 * marketing origin (callers then show a code per store).
 */
export function getBrandMobileAppShortLink(): string | null {
  const origin = brand.web.marketing?.canonicalOrigin;
  if (
    !origin ||
    getBrandMobileApps() === null ||
    !URL.canParse(PHONE_APP_SHORT_LINK_PATH, origin)
  ) {
    return null;
  }
  return new URL(PHONE_APP_SHORT_LINK_PATH, origin).href;
}

/**
 * The current brand's public github.com source repository, or `null` when
 * the brand declares none or its URL is not a github.com repository. The
 * GitHub star prompt (CAN-5604) never counts or shows when this is `null`,
 * which includes the default `canopy` brand and the default E2E build.
 */
export function getBrandSourceRepository(): BrandSourceRepository | null {
  // The annotated alias: the generated per-brand module infers a narrow
  // `web` shape that omits `marketing` for brands that do not declare it.
  const repository = brand.web.marketing?.sourceRepository;
  if (!repository || !parseGitHubRepositoryUrl(repository.url).ok) {
    return null;
  }
  return repository;
}

/**
 * The public list of every flow that leaves the device (`HOSTED-SERVICES.md`
 * at the root of the brand's source repository), or `null` when the brand
 * publishes no source repository. Linked from Settings → Privacy.
 */
export function getBrandHostedServicesUrl(): string | null {
  const repository = getBrandSourceRepository();
  if (!repository) {
    return null;
  }
  return `${repository.url.replace(/\/+$/, '')}/blob/HEAD/HOSTED-SERVICES.md`;
}

/**
 * Stable short-hand accessors for the most common brand-name slots. These are
 * re-evaluated lazily through getters so test setups that swap the brand
 * runtime module see the new values without import-order surprises.
 */
export const brandText = {
  get appName(): string {
    return BRAND.displayName;
  },
  get shortName(): string {
    return BRAND.shortName;
  },
  get serverName(): string {
    return BRAND.serverDisplayName;
  },
  get cliName(): string {
    return BRAND.cliName;
  },
  get bundleId(): string {
    return BRAND.appId;
  },
  get description(): string {
    return BRAND.description;
  },
} as const;

/**
 * Replace `{app}`, `{server}`, `{cli}`, `{short}` tokens in a template string
 * with the current brand's display names. Used for short labels and reserved
 * messages where word-by-word substitution is grammatically safe.
 *
 * Sentences whose grammar varies by platform MUST be expressed as full
 * sentences in `ui-text.ts` (resolved with `pt()`), not assembled from tokens.
 */
export function formatBrandText(template: string): string {
  return template
    .replace(/\{app\}/g, brandText.appName)
    .replace(/\{server\}/g, brandText.serverName)
    .replace(/\{cli\}/g, brandText.cliName)
    .replace(/\{short\}/g, brandText.shortName);
}
