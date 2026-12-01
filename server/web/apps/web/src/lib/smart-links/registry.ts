/**
 * The closed registry of Growth smart links (GRO-224).
 *
 * A smart link is `/go/<key>`. The key selects the website destination for
 * desktop and unknown visitors; phones are sent to the brand's store listing
 * (`brand.web.mobileApps`). Destinations are code constants on purpose: the
 * route never reads a destination from the request, so it cannot become an
 * open redirect. Adding a link means adding an entry here and documenting it in
 * `docs/web-smart-links.md`.
 */

interface SmartLinkDefinition {
  /** Same-origin website path for desktop and unknown visitors. */
  readonly webPath: string;
  /**
   * Brands that serve `webPath`. Omitted means every brand. A brand outside the
   * list gets the safe fallback, exactly like an unregistered key.
   */
  readonly brandIds?: readonly string[];
}

/** Every registered key. `SMART_LINKS` below must define each one. */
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

/** First path segment of every smart link. */
export const SMART_LINK_PATH_PREFIX = '/go';

/** Website destination for an unregistered key or an unknown brand. */
export const SMART_LINK_FALLBACK_WEB_PATH = '/';

/**
 * Website the desktop 1-click CTAs fall back to when the app does not open.
 * Derived from the registry so the smart links and the share CTAs agree.
 */
export const DESKTOP_APP_FALLBACK_WEB_PATH: string =
  SMART_LINKS.download.webPath;

/**
 * Own-property lookup: a request-supplied key such as `__proto__` or
 * `constructor` must never resolve through the prototype chain.
 */
export function isSmartLinkKey(value: string): value is SmartLinkKey {
  return SMART_LINK_KEYS.some((key): boolean => key === value);
}

/**
 * The website path a registered key routes to for `brandId`, or `null` when the
 * key is unregistered or its destination is not served for that brand.
 */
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

/**
 * `download_attribution_events.surface` for a store-routed click on `key`
 * (VARCHAR(32); the registry test bounds every key).
 */
export function smartLinkSurface(key: SmartLinkKey): string {
  return `smart-link:${key}`;
}
