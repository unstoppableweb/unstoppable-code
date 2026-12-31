import { WEB_BRANDS } from '@canopy/brand/web';
import type { WebBrandRuntime } from '@canopy/protocol/brand';

export const MOBILE_OAUTH_APP_LINK_PATH =
  '/api/mobile/oauth-app-callback' as const;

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

export function resolveAndroidAppLinkBrand(
  host: string | null,
): WebBrandRuntime | null {
  return host === null ? null : (androidAppLinkFor(host)?.brand ?? null);
}

export function isMobileOAuthAppLinkHost(host: string | null): boolean {
  return resolveAndroidAppLinkBrand(host) !== null;
}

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
