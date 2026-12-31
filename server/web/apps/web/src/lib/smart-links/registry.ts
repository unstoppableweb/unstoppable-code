interface SmartLinkDefinition {
  readonly webPath: string;
  readonly brandIds?: readonly string[];
}

export const SMART_LINK_KEYS = ['download', 'home', 'mobile-app'] as const;

export type SmartLinkKey = (typeof SMART_LINK_KEYS)[number];

const SMART_LINKS: Readonly<Record<SmartLinkKey, SmartLinkDefinition>> = {
  download: { webPath: '/download' },
  home: { webPath: '/' },
  'mobile-app': {
    webPath: '/products/mobile-app',
    brandIds: ['unstoppable-code'],
  },
};

export const SMART_LINK_PATH_PREFIX = '/go';

export const SMART_LINK_FALLBACK_WEB_PATH = '/';

export const DESKTOP_APP_FALLBACK_WEB_PATH: string =
  SMART_LINKS.download.webPath;

export function isSmartLinkKey(value: string): value is SmartLinkKey {
  return SMART_LINK_KEYS.some((key): boolean => key === value);
}

export function smartLinkWebPathFor(
  key: string,
  brandId: string,
): string | null {
  if (!isSmartLinkKey(key)) return null;
  const definition = SMART_LINKS[key];
  if (
    definition.brandIds !== undefined &&
    !definition.brandIds.includes(brandId)
  ) {
    return null;
  }
  return definition.webPath;
}

export function smartLinkSurface(key: SmartLinkKey): string {
  return `smart-link:${key}`;
}
