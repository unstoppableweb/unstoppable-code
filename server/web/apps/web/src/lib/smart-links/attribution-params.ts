import type { LastTouch } from '@/lib/hosted-ports/server';

/**
 * Campaign, referral, and ad-click parameters a smart link carries across its
 * redirect, in the order they are re-emitted. Anything else on the request is
 * dropped: a smart link forwards attribution, not arbitrary query strings.
 */
const SMART_LINK_ATTRIBUTION_PARAMS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'ref',
  'gclid',
  'fbclid',
] as const;

type SmartLinkAttributionParam = (typeof SMART_LINK_ATTRIBUTION_PARAMS)[number];

/** Validated attribution parameters, keyed by their query name. */
export type SmartLinkAttribution = Partial<
  Record<SmartLinkAttributionParam, string>
>;

/**
 * Same charset as the tracked-UTM contract (`utm-contract.ts`), with room for
 * ad-click identifiers. Values are re-encoded into store URLs and the install
 * referrer, so anything outside URL-unreserved characters is dropped rather
 * than escaped.
 */
const ATTRIBUTION_VALUE_PATTERN = /^[A-Za-z0-9._~-]{1,256}$/;

/** Apple's documented maximum length for an App Store campaign token. */
const APP_STORE_CAMPAIGN_TOKEN_MAX_LENGTH = 40;

/**
 * Read the allowlisted attribution parameters from a smart-link request. A
 * repeated, empty, or unsafe parameter is dropped, never guessed at.
 */
export function readSmartLinkAttribution(
  searchParams: URLSearchParams,
): SmartLinkAttribution {
  const attribution: SmartLinkAttribution = {};
  for (const name of SMART_LINK_ATTRIBUTION_PARAMS) {
    const values = searchParams.getAll(name);
    if (values.length === 1 && ATTRIBUTION_VALUE_PATTERN.test(values[0])) {
      attribution[name] = values[0];
    }
  }
  return attribution;
}

/**
 * Whether the attribution proxy recorded THIS click as a PageVisit.
 *
 * Capture returns the browser to the same URL, so a captured click still
 * carries `utm_source` and `utm_campaign`, and the signed last-touch cookie set
 * alongside holds the same values in the normalized (lowercase) form the
 * capture stored. A request whose tracked values match that cookie is the click
 * the proxy just recorded; anything else — an untagged click on an old cookie,
 * a campaign the proxy rejected, a crawler — was not.
 */
export function isCapturedClick(
  attribution: SmartLinkAttribution,
  lastTouch: LastTouch | null,
): boolean {
  if (lastTouch === null || attribution.utm_source === undefined) return false;
  return (
    attribution.utm_source.toLowerCase() === lastTouch.source &&
    (attribution.utm_campaign?.toLowerCase() ?? null) === lastTouch.campaignCode
  );
}

/** The attribution without the two parameters the proxy records visits from. */
export function withoutTrackedCampaign(
  attribution: SmartLinkAttribution,
): SmartLinkAttribution {
  const rest: SmartLinkAttribution = { ...attribution };
  delete rest.utm_source;
  delete rest.utm_campaign;
  return rest;
}

/**
 * The campaign for the store parameters: the request's own source and campaign
 * when either is present, otherwise the last-touch cookie, so a source and a
 * campaign from different clicks are never mixed. The cookie covers a visitor
 * who reaches `/go/<key>` from a campaign landing elsewhere on the site.
 */
export function withLastTouchCampaign(
  attribution: SmartLinkAttribution,
  lastTouch: LastTouch | null,
): SmartLinkAttribution {
  if (
    lastTouch === null ||
    attribution.utm_source !== undefined ||
    attribution.utm_campaign !== undefined
  ) {
    return attribution;
  }
  return {
    ...attribution,
    utm_source: lastTouch.source,
    ...(lastTouch.campaignCode !== null
      ? { utm_campaign: lastTouch.campaignCode }
      : {}),
  };
}

function attributionQuery(attribution: SmartLinkAttribution): URLSearchParams {
  const query = new URLSearchParams();
  for (const name of SMART_LINK_ATTRIBUTION_PARAMS) {
    const value = attribution[name];
    if (value !== undefined) query.set(name, value);
  }
  return query;
}

/**
 * App Store listing with the campaign token (`ct`) App Store Connect reports
 * on. The campaign wins; the source stands in when there is no campaign.
 */
export function decorateAppStoreUrl(
  storeUrl: string,
  attribution: SmartLinkAttribution,
): string {
  const token = attribution.utm_campaign ?? attribution.utm_source;
  if (token === undefined) return storeUrl;
  const url = new URL(storeUrl);
  url.searchParams.set(
    'ct',
    token.slice(0, APP_STORE_CAMPAIGN_TOKEN_MAX_LENGTH),
  );
  return url.toString();
}

/**
 * Google Play listing with every attribution parameter encoded into
 * `referrer`, which the Play Install Referrer API hands to the installed app.
 */
export function decoratePlayStoreUrl(
  storeUrl: string,
  attribution: SmartLinkAttribution,
): string {
  const referrer = attributionQuery(attribution).toString();
  if (referrer === '') return storeUrl;
  const url = new URL(storeUrl);
  url.searchParams.set('referrer', referrer);
  return url.toString();
}

/** Same-origin website path with the attribution parameters appended. */
export function decorateWebPath(
  webPath: string,
  attribution: SmartLinkAttribution,
): string {
  const query = attributionQuery(attribution).toString();
  return query === '' ? webPath : `${webPath}?${query}`;
}
