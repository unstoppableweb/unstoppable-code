import type { UnifiedPluginEntry } from '@canopy/ui-app/capability';

type AddIntentConnection = 'none' | 'opening' | 'live' | 'unavailable';

export type MarketplacePluginTarget =
  | {
      readonly kind: 'catalog';
      readonly marketplaceId: string;
      readonly pluginName: string;
    }
  | { readonly kind: 'curated'; readonly pluginName: string };

export function marketplacePluginTargetKey(
  target: MarketplacePluginTarget,
): string {
  return JSON.stringify(
    target.kind === 'catalog'
      ? [target.kind, target.marketplaceId, target.pluginName]
      : [target.kind, target.pluginName],
  );
}

/**
 * The exact listing a row's Add names (CAN-7442), not an installed copy
 * inferred from its display name or synced inventory.
 */
function pluginAddTarget(
  entry: UnifiedPluginEntry,
): MarketplacePluginTarget | null {
  if (entry.ref.type === 'curated-plugin')
    return { kind: 'curated', pluginName: entry.ref.key };
  if (entry.ref.type === 'marketplace-plugin')
    return {
      kind: 'catalog',
      marketplaceId: entry.ref.marketplaceId,
      pluginName: entry.ref.pluginName,
    };
  return null;
}

/** Match the exact listing in the caller's current, eligible projection. */
export function resolveMarketplaceAddListing(
  entry: UnifiedPluginEntry,
  listings: readonly UnifiedPluginEntry[],
): MarketplacePluginTarget | null {
  const target = pluginAddTarget(entry);
  if (target === null) return null;
  const key = marketplacePluginTargetKey(target);
  const matches = (candidate: UnifiedPluginEntry): boolean => {
    if (candidate.id !== entry.id) return false;
    const candidateTarget = pluginAddTarget(candidate);
    return (
      candidateTarget !== null &&
      marketplacePluginTargetKey(candidateTarget) === key
    );
  };
  return listings.some(
    (candidate) =>
      matches(candidate) || candidate.marketplaceListings?.some(matches),
  )
    ? target
    : null;
}

export type AddIntentResolution = 'none' | 'waiting' | 'ready' | 'stale';

/** The query parameter a row's Add sets to start the install on arrival. */
export const MARKETPLACE_ADD_INTENT_PARAM = 'intent';
const MARKETPLACE_ADD_INTENT = 'add';
const ADD_NAVIGATION_PREFIX = MARKETPLACE_ADD_INTENT + ':';

/** Whether the address bar carries the add intent. */
export function hasMarketplaceAddIntent(search: string): boolean {
  const marker = new URLSearchParams(search).get(MARKETPLACE_ADD_INTENT_PARAM);
  return (
    marker === MARKETPLACE_ADD_INTENT ||
    marker?.startsWith(ADD_NAVIGATION_PREFIX) === true
  );
}

/** An earlier nonce for the same destination can arrive before the new push. */
function isOtherAddNavigation(
  href: string,
  destination: string,
  origin: string,
): boolean {
  const actual = new URL(href, origin);
  const expected = new URL(destination, origin);
  const marker = actual.searchParams.get(MARKETPLACE_ADD_INTENT_PARAM);
  if (marker?.startsWith(ADD_NAVIGATION_PREFIX) !== true) return false;
  actual.searchParams.delete(MARKETPLACE_ADD_INTENT_PARAM);
  expected.searchParams.delete(MARKETPLACE_ADD_INTENT_PARAM);
  return actual.href === expected.href;
}

type BrowserRoute = Pick<Location, 'href' | 'origin' | 'pathname' | 'search'>;

interface MarketplaceAddIntent {
  observe(
    attempt: number,
    pathname: string | null,
    search: string,
    location: BrowserRoute,
  ): void;
  clearRoute(): void;
  stage(
    href: string,
    target: MarketplacePluginTarget,
    attempt: number,
    connection: AddIntentConnection,
    pathname: string | null,
    location: BrowserRoute,
  ): string | null;
  resolve(
    path: string,
    target: MarketplacePluginTarget | null,
    wait: boolean,
    location: BrowserRoute,
  ): AddIntentResolution;
}

/** One list Add, held in memory by the calling Marketplace provider. */
export function createMarketplaceAddIntent(): MarketplaceAddIntent {
  let pending: {
    readonly attempt: number;
    readonly origin: string;
    readonly href: string;
    readonly pathname: string;
    readonly target: string;
    arrived: boolean;
  } | null = null;
  let current: {
    attempt: number;
    pathname: string | null;
    href: string;
  } | null = null;

  function observe(
    attempt: number,
    pathname: string | null,
    search: string,
    location: BrowserRoute,
  ): void {
    const { pathname: browserPath, search: browserSearch } = location;
    const href = browserPath + browserSearch;
    const committed =
      browserPath === pathname &&
      new URLSearchParams(browserSearch).toString() === search;
    current = committed ? { attempt, pathname, href } : null;
    const intent = pending;
    if (intent !== null) {
      if (
        intent.attempt !== attempt ||
        (committed &&
          href !== intent.href &&
          (intent.arrived ||
            (href !== intent.origin &&
              !isOtherAddNavigation(href, intent.href, location.origin))))
      )
        pending = null;
      else if (committed && href === intent.href) intent.arrived = true;
    }
  }

  function clearRoute(): void {
    current = null;
  }

  function stage(
    href: string,
    target: MarketplacePluginTarget,
    attempt: number,
    connection: AddIntentConnection,
    pathname: string | null,
    location: BrowserRoute,
  ): string | null {
    const origin = location.pathname + location.search;
    if (
      (connection !== 'opening' && connection !== 'live') ||
      pathname === null ||
      current?.pathname !== pathname ||
      current.attempt !== attempt ||
      current.href !== origin ||
      location.pathname !== pathname
    )
      return null;
    const destination = new URL(href, location.href);
    if (destination.origin !== location.origin) return null;
    const nonce = globalThis.crypto?.randomUUID?.();
    if (nonce === undefined) return null;
    // This identifies one navigation; only the in-memory record authorizes Add.
    destination.searchParams.set(
      MARKETPLACE_ADD_INTENT_PARAM,
      ADD_NAVIGATION_PREFIX + nonce,
    );
    pending = {
      attempt,
      origin,
      href: destination.pathname + destination.search,
      pathname: destination.pathname,
      target: marketplacePluginTargetKey(target),
      arrived: false,
    };
    return pending.href;
  }

  function resolve(
    path: string,
    target: MarketplacePluginTarget | null,
    wait: boolean,
    location: BrowserRoute,
  ): AddIntentResolution {
    const href = location.pathname + location.search;
    const committed = current;
    const intent = pending;
    if (
      committed?.pathname !== path ||
      committed.href !== href ||
      intent === null ||
      intent.pathname !== path ||
      committed.attempt !== intent.attempt
    )
      return 'none';
    if (href !== intent.href) {
      // Leave the stale marker inert. Stripping it now would commit a new
      // (unmarked) URL and tear down the still-pending navigation.
      return !intent.arrived &&
        isOtherAddNavigation(href, intent.href, location.origin)
        ? 'stale'
        : 'none';
    }
    if (
      target === null ||
      marketplacePluginTargetKey(target) !== intent.target
    ) {
      pending = null;
      return 'none';
    }
    if (wait) return 'waiting';
    pending = null;
    return 'ready';
  }
  return { observe, clearRoute, stage, resolve };
}
