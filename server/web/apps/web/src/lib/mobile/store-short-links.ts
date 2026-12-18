// ---------------------------------------------------------------------------
// Short links to the phone app store listings: `/ios` and `/android`, and
// `/app`, which sends each phone to its own store.
//
// The download page's QR codes carry these instead of the full store
// addresses (Daniil, 2026-12-02: "short links"), so each code needs fewer,
// bigger dots: 29 modules a side at error correction Q, where the full
// addresses at H were 41 and 49.
//
// Each brand's listings come from its brand pack (`web.mobileApps`), and its
// short links answer only on its own marketing hosts: the apex of its
// `web.marketing.canonicalOrigin` and the brand's hostnames under it. A brand
// without a canonical origin or a listing gets no short link, and its codes
// carry the store address itself.
//
// `/app` lets one code serve both phones (the desktop sidebar prompt): an
// iPhone, iPad or iPod goes to the App Store, an Android phone to Google
// Play, and anything else (an iPad asking for the desktop site, a computer)
// to the download page, which lists both stores.
//
// `next.config.ts` loads this module at config time, so it imports nothing
// that needs the `@/` alias or a workspace package.
// ---------------------------------------------------------------------------

/** A phone app store a brand can list its app in. */
export type ShortLinkStore = 'apple-app-store' | 'google-play';

/** The short link's path for each store. */
export const STORE_SHORT_LINK_PATHS: Readonly<Record<ShortLinkStore, string>> =
  {
    'apple-app-store': '/ios',
    'google-play': '/android',
  };

/** The short link that picks the visitor's store by device. */
export const PHONE_APP_SHORT_LINK_PATH = '/app';

/** Where `/app` sends a visitor whose device it does not recognize. */
const PHONE_APP_FALLBACK_PATH = '/download';

/** User agents `/app` sends to each store, as anchored `has` patterns. */
const STORE_USER_AGENT_PATTERNS: Readonly<Record<ShortLinkStore, string>> = {
  'apple-app-store': '.*(?:iPhone|iPad|iPod).*',
  'google-play': '.*Android.*',
};

/** The brand facts the short links read. */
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

/** One `next.config.ts` redirect. */
export interface StoreShortLinkRedirect {
  readonly source: string;
  readonly destination: string;
  readonly permanent: false;
  // Mutable, as Next's `Redirect` type declares it.
  has: (
    | { type: 'host'; value: string }
    | { type: 'header'; key: string; value: string }
  )[];
}

function present(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

/** The store listing a brand declares, or undefined. */
function listingFor(
  brand: ShortLinkBrand,
  store: ShortLinkStore,
): string | undefined {
  const apps = brand.web.mobileApps;
  const url =
    store === 'apple-app-store' ? apps?.appStoreUrl : apps?.playStoreUrl;
  return present(url) ? url : undefined;
}

/**
 * The short link a QR code for `store` carries on a brand's marketing origin,
 * or null when the brand has no canonical origin or no listing in that store.
 */
export function storeShortLinkUrl(
  brand: ShortLinkBrand,
  store: ShortLinkStore,
): string | null {
  const origin = brand.web.marketing?.canonicalOrigin;
  if (!present(origin) || listingFor(brand, store) === undefined) return null;
  return new URL(STORE_SHORT_LINK_PATHS[store], origin).href;
}

/**
 * The one short link a QR code for both phones carries on a brand's
 * marketing origin, or null when the brand has no canonical origin or no
 * store listing at all.
 */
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

/** The hosts a brand's marketing site answers on, as a `has` host pattern. */
function marketingHostPattern(origin: string, hostnames: readonly string[]) {
  const apex = new URL(origin).host;
  const hosts = [
    apex,
    ...hostnames.filter((host) => host.endsWith(`.${apex}`)),
  ];
  return `(?:${[...new Set(hosts)].map(escapeRegExp).join('|')})`;
}

/**
 * Temporary redirects from `/ios` and `/android` to each brand's store
 * listings, and from `/app` to the listing for the visitor's phone (the
 * download page otherwise), matched on that brand's marketing hosts.
 * Temporary, not permanent: printed codes outlive a listing's address, and a
 * cached 308 would pin browsers to the old one. Next tries redirects in
 * order, so each `/app` store entry precedes its fallback.
 */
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
