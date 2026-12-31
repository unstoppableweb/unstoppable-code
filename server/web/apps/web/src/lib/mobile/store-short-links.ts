export type ShortLinkStore = 'apple-app-store' | 'google-play';

export const STORE_SHORT_LINK_PATHS: Readonly<Record<ShortLinkStore, string>> =
  {
    'apple-app-store': '/ios',
    'google-play': '/android',
  };

export const PHONE_APP_SHORT_LINK_PATH = '/app';

const PHONE_APP_FALLBACK_PATH = '/download';

const STORE_USER_AGENT_PATTERNS: Readonly<Record<ShortLinkStore, string>> = {
  'apple-app-store': '.*(?:iPhone|iPad|iPod).*',
  'google-play': '.*Android.*',
};

export interface ShortLinkBrand {
  readonly web: {
    readonly hostnames: readonly string[];
    readonly mobileApps?: {
      readonly appStoreUrl?: string;
      readonly playStoreUrl?: string;
    } | null;
    readonly marketing?: {
      readonly canonicalOrigin?: string;
    } | null;
  };
}

export interface StoreShortLinkRedirect {
  readonly source: string;
  readonly destination: string;
  readonly permanent: false;
  has: (
    | { type: 'host'; value: string }
    | { type: 'header'; key: string; value: string }
  )[];
}

function present(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

function listingFor(
  brand: ShortLinkBrand,
  store: ShortLinkStore,
): string | undefined {
  const apps = brand.web.mobileApps;
  const url =
    store === 'apple-app-store' ? apps?.appStoreUrl : apps?.playStoreUrl;
  return present(url) ? url : undefined;
}

export function storeShortLinkUrl(
  brand: ShortLinkBrand,
  store: ShortLinkStore,
): string | null {
  const origin = brand.web.marketing?.canonicalOrigin;
  if (!present(origin) || listingFor(brand, store) === undefined) return null;
  return new URL(STORE_SHORT_LINK_PATHS[store], origin).href;
}

export function phoneAppShortLinkUrl(brand: ShortLinkBrand): string | null {
  const origin = brand.web.marketing?.canonicalOrigin;
  if (
    !present(origin) ||
    (listingFor(brand, 'apple-app-store') === undefined &&
      listingFor(brand, 'google-play') === undefined)
  ) {
    return null;
  }
  return new URL(PHONE_APP_SHORT_LINK_PATH, origin).href;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function marketingHostPattern(origin: string, hostnames: readonly string[]) {
  const apex = new URL(origin).host;
  const hosts = [
    apex,
    ...hostnames.filter((host) => host.endsWith(`.${apex}`)),
  ];
  return `(?:${[...new Set(hosts)].map(escapeRegExp).join('|')})`;
}

export function storeShortLinkRedirects(
  brands: readonly ShortLinkBrand[],
): StoreShortLinkRedirect[] {
  const redirects: StoreShortLinkRedirect[] = [];
  for (const brand of brands) {
    const origin = brand.web.marketing?.canonicalOrigin;
    if (!present(origin)) continue;
    const host = marketingHostPattern(origin, brand.web.hostnames);
    let listed = false;
    for (const store of ['apple-app-store', 'google-play'] as const) {
      const destination = listingFor(brand, store);
      if (destination === undefined) continue;
      listed = true;
      redirects.push(
        {
          source: STORE_SHORT_LINK_PATHS[store],
          destination,
          permanent: false,
          has: [{ type: 'host', value: host }],
        },
        {
          source: PHONE_APP_SHORT_LINK_PATH,
          destination,
          permanent: false,
          has: [
            { type: 'host', value: host },
            {
              type: 'header',
              key: 'user-agent',
              value: STORE_USER_AGENT_PATTERNS[store],
            },
          ],
        },
      );
    }
    if (listed) {
      redirects.push({
        source: PHONE_APP_SHORT_LINK_PATH,
        destination: PHONE_APP_FALLBACK_PATH,
        permanent: false,
        has: [{ type: 'host', value: host }],
      });
    }
  }
  return redirects;
}
