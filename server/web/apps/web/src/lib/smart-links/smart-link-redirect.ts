import type { BrandWebMobileApps } from '@canopy/protocol/brand';
import type { LastTouch } from '@/lib/hosted-ports/server';
import {
  decorateAppStoreUrl,
  decoratePlayStoreUrl,
  decorateWebPath,
  isCapturedClick,
  readSmartLinkAttribution,
  withLastTouchCampaign,
  withoutTrackedCampaign,
} from './attribution-params';
import { classifySmartLinkPlatform, type SmartLinkPlatform } from './platform';
import {
  isSmartLinkKey,
  SMART_LINK_FALLBACK_WEB_PATH,
  smartLinkWebPathFor,
  type SmartLinkKey,
} from './registry';
import { resolveSmartLinkRoute, type SmartLinkTarget } from './resolve';

export interface SmartLinkRedirectInput {
  /** The `/go/<key>` path segment, untrusted. */
  readonly key: string;
  readonly userAgent: string | null;
  readonly searchParams: URLSearchParams;
  /** The verified last-touch cookie, or `null`. */
  readonly lastTouch: LastTouch | null;
  /** The request host's brand, or `null` when the host is not a brand. */
  readonly brand: {
    readonly id: string;
    readonly mobileApps: BrandWebMobileApps | null | undefined;
  } | null;
}

export interface SmartLinkRedirect {
  /** Registered key that resolved, or `null` for the safe fallback. */
  readonly key: SmartLinkKey | null;
  readonly platform: SmartLinkPlatform;
  readonly target: Exclude<SmartLinkTarget, 'desktop-app'>;
  /** Absolute store URL, or a same-origin path for the website. */
  readonly location: string;
  /**
   * Whether the attribution proxy recorded this click as a PageVisit, so the
   * visit cookie on the request identifies this click and not an earlier one.
   */
  readonly captured: boolean;
}

/**
 * A store listing from brand configuration, or `null` unless it is an
 * absolute `https:` URL. A misconfigured listing degrades to the website
 * instead of failing the redirect.
 */
function storeListingUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Resolve a `/go/<key>` request to its redirect. Pure: the route handler owns
 * the request, cookies, headers, and measurement.
 *
 * - Phones go to the brand's store listing for their platform, carrying the
 *   campaign (App Store `ct`, Google Play `referrer`).
 * - Everything else, including a phone whose brand has no listing, goes to
 *   the key's same-origin website path with the request's attribution
 *   parameters, minus a source and campaign the proxy already recorded for
 *   this click (`isCapturedClick`): re-sending `utm_source` to the website
 *   landing would record the same click a second time. Values recovered from
 *   the last-touch cookie are never copied onto the website URL either.
 * - An unregistered key, a key the brand does not serve, or an unknown brand
 *   gets the home page: a mistyped campaign link still lands somewhere useful
 *   instead of an error page.
 *
 * No destination is ever read from the request, so this cannot redirect
 * off-site except to the brand's own store listings.
 */
export function resolveSmartLinkRedirect(
  input: SmartLinkRedirectInput,
): SmartLinkRedirect {
  const platform = classifySmartLinkPlatform(input.userAgent);
  const requestAttribution = readSmartLinkAttribution(input.searchParams);
  const captured = isCapturedClick(requestAttribution, input.lastTouch);
  const websiteAttribution = captured
    ? withoutTrackedCampaign(requestAttribution)
    : requestAttribution;
  const webPath =
    input.brand === null
      ? null
      : smartLinkWebPathFor(input.key, input.brand.id);

  if (webPath === null || input.brand === null || !isSmartLinkKey(input.key)) {
    return {
      key: null,
      platform,
      target: 'website',
      location: decorateWebPath(
        SMART_LINK_FALLBACK_WEB_PATH,
        websiteAttribution,
      ),
      captured,
    };
  }

  const mobileApps = input.brand.mobileApps;
  const route = resolveSmartLinkRoute(platform, {
    webUrl: webPath,
    appStoreUrl: storeListingUrl(mobileApps?.appStoreUrl),
    playStoreUrl: storeListingUrl(mobileApps?.playStoreUrl),
  });
  const campaign = withLastTouchCampaign(requestAttribution, input.lastTouch);

  switch (route.target) {
    case 'app-store':
      return {
        key: input.key,
        platform,
        target: route.target,
        location: decorateAppStoreUrl(route.url, campaign),
        captured,
      };
    case 'play-store':
      return {
        key: input.key,
        platform,
        target: route.target,
        location: decoratePlayStoreUrl(route.url, campaign),
        captured,
      };
    case 'website':
    case 'desktop-app':
      // No desktop deep link is passed above, so `desktop-app` cannot occur;
      // it shares the website branch to keep the switch exhaustive.
      return {
        key: input.key,
        platform,
        target: 'website',
        location: decorateWebPath(webPath, websiteAttribution),
        captured,
      };
  }
}
