import { WEB_BRANDS } from '@canopy/brand/web';
import type { WebBrandRuntime } from '@canopy/protocol/brand';

export const MOBILE_OAUTH_APP_LINK_PATH =
  '/api/mobile/oauth-app-callback' as const;

// Server-side accept + Digital Asset Links publication list (CAN-7958): each
// brand's `web.mobileApps.androidAppLinkHosts`, with its Android package and
// app-signing certificate fingerprints. A list may keep a retired host that is
// no longer one of the brand's `web.hostnames` for already-installed releases;
// drop it from the pack together with the brand compatibility hostname after
// fleet migration. A brand without these fields publishes no asset links.
//
// Reads the pack directly rather than through `@/lib/brand`: these fields sit
// outside `web.marketing`, so the marketing switch never changes them.

interface AndroidAppLinkBrand {
  readonly brand: WebBrandRuntime;
  readonly androidPackage: string;
  readonly androidCertFingerprints: readonly string[];
}

function androidAppLinkFor(host: string): AndroidAppLinkBrand | null {
  for (const brand of WEB_BRANDS) {
    const mobileApps = brand.web.mobileApps;
    if (
      mobileApps?.androidPackage === undefined ||
      mobileApps.androidCertFingerprints === undefined ||
      mobileApps.androidAppLinkHosts?.includes(host) !== true
    ) {
      continue;
    }
    return {
      brand,
      androidPackage: mobileApps.androidPackage,
      androidCertFingerprints: mobileApps.androidCertFingerprints,
    };
  }
  return null;
}

/** The brand whose Android app claims `host` as a verified App Link host. */
export function resolveAndroidAppLinkBrand(
  host: string | null,
): WebBrandRuntime | null {
  return host === null ? null : (androidAppLinkFor(host)?.brand ?? null);
}

export function isMobileOAuthAppLinkHost(host: string | null): boolean {
  return resolveAndroidAppLinkBrand(host) !== null;
}

/**
 * The Digital Asset Links statement `/.well-known/assetlinks.json` publishes
 * on `host`, or null when no brand's Android app claims it.
 */
export function androidAssetLinksForHost(host: string | null) {
  const link = host === null ? null : androidAppLinkFor(host);
  if (link === null) return null;
  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: link.androidPackage,
        sha256_cert_fingerprints: [...link.androidCertFingerprints],
      },
    },
  ];
}
