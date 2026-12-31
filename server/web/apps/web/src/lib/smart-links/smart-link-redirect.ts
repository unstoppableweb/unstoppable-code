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
  readonly key: string;
  readonly userAgent: string | null;
  readonly searchParams: URLSearchParams;
  readonly lastTouch: LastTouch | null;
  readonly brand: {
    readonly id: string;
    readonly mobileApps: BrandWebMobileApps | null | undefined;
  } | null;
}

export interface SmartLinkRedirect {
  readonly key: SmartLinkKey | null;
  readonly platform: SmartLinkPlatform;
  readonly target: Exclude<SmartLinkTarget, 'desktop-app'>;
  readonly location: string;
  readonly captured: boolean;
}

function storeListingUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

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
      return {
        key: input.key,
        platform,
        target: 'website',
        location: decorateWebPath(webPath, websiteAttribution),
        captured,
      };
  }
}
