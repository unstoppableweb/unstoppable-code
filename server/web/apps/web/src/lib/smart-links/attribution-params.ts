import type { LastTouch } from '@/lib/hosted-ports/server';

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

export type SmartLinkAttribution = Partial<
  Record<SmartLinkAttributionParam, string>
>;

const ATTRIBUTION_VALUE_PATTERN = /^[A-Za-z0-9._~-]{1,256}$/;

const APP_STORE_CAMPAIGN_TOKEN_MAX_LENGTH = 40;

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

export function withoutTrackedCampaign(
  attribution: SmartLinkAttribution,
): SmartLinkAttribution {
  const rest: SmartLinkAttribution = { ...attribution };
  delete rest.utm_source;
  delete rest.utm_campaign;
  return rest;
}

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

export function decorateWebPath(
  webPath: string,
  attribution: SmartLinkAttribution,
): string {
  const query = attributionQuery(attribution).toString();
  return query === '' ? webPath : `${webPath}?${query}`;
}
