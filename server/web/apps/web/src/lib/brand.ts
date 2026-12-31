import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { BRAND_BY_HOSTNAME, WEB_BRANDS } from '@canopy/brand/web';
import {
  buildBrandPathPrefix,
  type BrandPathPrefix,
} from '@canopy/protocol/brand';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import {
  isSharedBackendApiRequest,
  normalizeHost,
  requestHost,
} from '@/lib/backend-api/shared-host';
import {
  allowsUnknownHostDefault,
  selfhostPublicHostname,
} from '@/lib/config/env';
import { loggerFor } from '@/lib/logger';
import { isMarketingSiteEnabled } from '@/lib/marketing-site';

const logger = loggerFor('brand');

export { normalizeHost };

function isLocalHost(host: string | null): boolean {
  return !host || host === 'localhost' || host === '127.0.0.1';
}

function canUseUnknownHostDefault(): boolean {
  return allowsUnknownHostDefault();
}

interface ServedBrands {
  readonly list: readonly WebBrandRuntime[];
  readonly byHostname: ReadonlyMap<string, WebBrandRuntime>;
}

function withoutMarketing(brand: WebBrandRuntime): WebBrandRuntime {
  if (brand.web.marketing === undefined) return brand;
  const web: WebBrandRuntime['web'] = { ...brand.web };
  delete web.marketing;
  return { ...brand, web };
}

let servedBrandsCache: {
  readonly marketingOn: boolean;
  readonly brands: ServedBrands;
} | null = null;

function servedBrands(): ServedBrands {
  const marketingOn = isMarketingSiteEnabled();
  if (servedBrandsCache?.marketingOn === marketingOn) {
    return servedBrandsCache.brands;
  }
  const brands: ServedBrands = marketingOn
    ? { list: WEB_BRANDS, byHostname: BRAND_BY_HOSTNAME }
    : (() => {
        const stripped = new Map(
          WEB_BRANDS.map((brand) => [brand.id, withoutMarketing(brand)]),
        );
        const servedFor = (brand: WebBrandRuntime): WebBrandRuntime =>
          stripped.get(brand.id) ?? withoutMarketing(brand);
        return {
          list: WEB_BRANDS.map(servedFor),
          byHostname: new Map(
            [...BRAND_BY_HOSTNAME].map(([host, brand]) => [
              host,
              servedFor(brand),
            ]),
          ),
        };
      })();
  servedBrandsCache = { marketingOn, brands };
  return brands;
}

export function isMarketingSwitchedOffFor(brandId: string): boolean {
  if (isMarketingSiteEnabled()) return false;
  const declared = WEB_BRANDS.find((brand) => brand.id === brandId);
  return declared?.web.marketing !== undefined;
}

const MAX_UNKNOWN_FALLBACK_HOST_WARNINGS = 100;
const warnedUnknownFallbackHosts = new Set<string>();
let warnedUnknownFallbackHostLimit = false;

function warnUnknownHostFallback(host: string): void {
  if (warnedUnknownFallbackHosts.has(host)) return;
  if (warnedUnknownFallbackHosts.size >= MAX_UNKNOWN_FALLBACK_HOST_WARNINGS) {
    if (!warnedUnknownFallbackHostLimit) {
      warnedUnknownFallbackHostLimit = true;
      logger.warn('Additional unknown brand hosts fell back to default brand');
    }
    return;
  }
  warnedUnknownFallbackHosts.add(host);
  logger.warn('Unknown brand host fell back to default brand', { host });
}

export function getDefaultBrand(): WebBrandRuntime {
  const brands = servedBrands().list;
  const requested = process.env.CANOPY_WEB_DEFAULT_BRAND;
  const match = requested
    ? brands.find((brand) => brand.id === requested)
    : undefined;
  return match ?? brands.find((brand) => brand.id === 'canopy') ?? brands[0];
}

export function resolveBrandById(id: string): WebBrandRuntime | null {
  return servedBrands().list.find((brand) => brand.id === id) ?? null;
}

function findBrandByNamespace(
  namespace: string | undefined,
  field: 'apiNamespace' | 'wellKnownNamespace',
): WebBrandRuntime | undefined {
  if (namespace === undefined) return undefined;
  return servedBrands().list.find((brand) => brand.web[field] === namespace);
}

export function resolveBrandFromHost(
  hostHeader: string | null,
): WebBrandRuntime | null {
  const host = normalizeHost(hostHeader);
  if (host === null || isLocalHost(host)) {
    return getDefaultBrand();
  }

  const matched = servedBrands().byHostname.get(host);
  if (matched) {
    return matched;
  }

  const selfhostHost = selfhostPublicHostname();
  if (selfhostHost !== null && host.replace(/\.$/, '') === selfhostHost) {
    return getDefaultBrand();
  }

  if (canUseUnknownHostDefault()) {
    warnUnknownHostFallback(host);
    return getDefaultBrand();
  }

  return null;
}

function brandNotFound(): Response {
  return new Response('Not found', {
    status: 404,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function resolveBrandFromOrigin(
  originHeader: string | null,
): WebBrandRuntime | null {
  if (!originHeader) return null;
  try {
    const origin = new URL(originHeader);
    const hostname = origin.hostname.toLowerCase();
    if (
      origin.protocol !== 'https:' ||
      origin.port !== '' ||
      originHeader !== `https://${hostname}` ||
      isLocalHost(hostname)
    ) {
      return null;
    }
    return servedBrands().byHostname.get(hostname) ?? null;
  } catch {
    return null;
  }
}

interface RequestingBrandPage {
  brand: WebBrandRuntime;
  origin: string;
}

function brandPageFromOrigin(origin: string): RequestingBrandPage | null {
  const brand = resolveBrandFromOrigin(origin);
  return brand ? { brand, origin } : null;
}

export function resolveRequestingBrandPage(
  headerSource: Headers,
): RequestingBrandPage | null {
  const origin = headerSource.get('origin');
  if (origin !== null) return brandPageFromOrigin(origin);
  const referer = headerSource.get('referer');
  if (!referer) return null;
  try {
    return brandPageFromOrigin(new URL(referer).origin);
  } catch {
    return null;
  }
}

function resolveBrandFromRequestingPage(
  headerSource: Headers,
): WebBrandRuntime | null {
  return resolveRequestingBrandPage(headerSource)?.brand ?? null;
}

export function resolveBrandFromOAuthCallbackURL(
  callbackURL: unknown,
): WebBrandRuntime | null {
  if (typeof callbackURL !== 'string') return null;
  try {
    return resolveBrandFromOrigin(new URL(callbackURL).origin);
  } catch {
    return null;
  }
}

export async function requireBrandForRequest(
  requestOrHeaders: Request | Headers,
): Promise<WebBrandRuntime | Response> {
  const headerSource =
    requestOrHeaders instanceof Request
      ? requestOrHeaders.headers
      : requestOrHeaders;
  const host = requestHost(headerSource);
  const brand = isSharedBackendApiRequest(headerSource, host)
    ? resolveBrandFromRequestingPage(headerSource)
    : resolveBrandFromHost(host);
  return brand ?? brandNotFound();
}

export async function requireBrandForRoute(
  request: Request,
  params: Promise<{ brandNamespace?: string }> | { brandNamespace?: string },
): Promise<WebBrandRuntime | Response> {
  const resolvedParams = await params;
  const host = requestHost(request.headers);
  const matched = host ? servedBrands().byHostname.get(host) : undefined;
  if (isSharedBackendApiRequest(request.headers, host)) {
    const originBrand = resolveBrandFromRequestingPage(request.headers);
    if (
      !originBrand ||
      (resolvedParams.brandNamespace !== undefined &&
        resolvedParams.brandNamespace !== originBrand.web.apiNamespace)
    ) {
      return brandNotFound();
    }
    return originBrand;
  }
  if (
    resolvedParams.brandNamespace !== undefined &&
    (isLocalHost(host) || (!matched && canUseUnknownHostDefault()))
  ) {
    const routeBrand = findBrandByNamespace(
      resolvedParams.brandNamespace,
      'apiNamespace',
    );
    if (routeBrand) return routeBrand;
  }

  const brandOrResponse = await requireBrandForRequest(request);
  if (brandOrResponse instanceof Response) return brandOrResponse;
  if (
    resolvedParams.brandNamespace !== undefined &&
    resolvedParams.brandNamespace !== brandOrResponse.web.apiNamespace
  ) {
    return brandNotFound();
  }
  return brandOrResponse;
}

export async function requireBrandForWellKnownRoute(
  request: Request,
  params: Promise<{ brandNamespace?: string }> | { brandNamespace?: string },
): Promise<WebBrandRuntime | Response> {
  const resolvedParams = await params;

  const routeBrand = findBrandByNamespace(
    resolvedParams.brandNamespace,
    'wellKnownNamespace',
  );
  if (routeBrand) return routeBrand;

  const brandOrResponse = await requireBrandForRequest(request);
  if (brandOrResponse instanceof Response) return brandOrResponse;
  if (
    resolvedParams.brandNamespace !== undefined &&
    resolvedParams.brandNamespace !== brandOrResponse.web.wellKnownNamespace
  ) {
    return brandNotFound();
  }
  return brandOrResponse;
}

export function isSharedBackendApiHostHeaders(
  currentHeaders: Headers,
): boolean {
  return isSharedBackendApiRequest(
    currentHeaders,
    normalizeHost(currentHeaders.get('host')),
  );
}

export function resolveBrandForCurrentHeaders(
  currentHeaders: Headers,
): WebBrandRuntime | null {
  return isSharedBackendApiHostHeaders(currentHeaders)
    ? resolveBrandFromRequestingPage(currentHeaders)
    : resolveBrandFromHost(currentHeaders.get('host'));
}

export async function getBrandForCurrentRequest(): Promise<WebBrandRuntime> {
  const brand = resolveBrandForCurrentHeaders(await headers());
  if (!brand) {
    notFound();
  }
  return brand;
}

export function getBrandPathPrefix(brand: WebBrandRuntime): BrandPathPrefix {
  return buildBrandPathPrefix(brand);
}
