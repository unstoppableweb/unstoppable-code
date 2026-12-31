import { BRAND, BRAND_THEME_COLOR_TABLES } from '@canopy/brand/current';
import type {
  BrandSourceRepository,
  BrandWebMobileApps,
  DesktopBrandRuntime,
} from '@canopy/protocol/brand';
import { parseGitHubRepositoryUrl } from '@canopy/protocol/settings/github-repository-url';

const defaultTheme = BRAND.theme.default;

export const brand: DesktopBrandRuntime = {
  ...BRAND,
  theme: {
    ...BRAND.theme,
    default: {
      ...defaultTheme,
      light: { ...defaultTheme.light, ...BRAND_THEME_COLOR_TABLES.light },
      dark: { ...defaultTheme.dark, ...BRAND_THEME_COLOR_TABLES.dark },
    },
  },
};

export function getBrandMobileApps(): BrandWebMobileApps | null {
  const mobileApps = brand.web.mobileApps;
  if (!mobileApps) {
    return null;
  }
  if (!mobileApps.appStoreUrl && !mobileApps.playStoreUrl) {
    return null;
  }
  return mobileApps;
}

const PHONE_APP_SHORT_LINK_PATH = '/app';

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

export function getBrandSourceRepository(): BrandSourceRepository | null {
  const repository = brand.web.marketing?.sourceRepository;
  if (!repository || !parseGitHubRepositoryUrl(repository.url).ok) {
    return null;
  }
  return repository;
}

export function getBrandHostedServicesUrl(): string | null {
  const repository = getBrandSourceRepository();
  if (!repository) {
    return null;
  }
  return `${repository.url.replace(/\/+$/, '')}/blob/HEAD/HOSTED-SERVICES.md`;
}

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

export function formatBrandText(template: string): string {
  return template
    .replace(/\{app\}/g, brandText.appName)
    .replace(/\{server\}/g, brandText.serverName)
    .replace(/\{cli\}/g, brandText.cliName)
    .replace(/\{short\}/g, brandText.shortName);
}
