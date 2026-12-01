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

/**
 * The brands this process serves (CAN-7958). Under
 * `CANOPY_WEB_MARKETING_SITE=off` each loses its `web.marketing` block, the
 * shape a brand without a marketing surface already has; under `on` they are
 * the pack's brands unchanged. Built on first use for each switch value, so
 * `next build` bakes nothing in and per-request cost stays a lookup.
 */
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

/**
 * Whether the marketing switch hides `brandId`'s marketing block: the switch
 * is off and the pack declares one. The served brand no longer shows that,
 * so the sitemap asks here.
 */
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

/** The brand a server-side call with no request and no chat brand acts under. */
export function getDefaultBrand(): WebBrandRuntime {
  const brands = servedBrands().list;
  const requested = process.env.CANOPY_WEB_DEFAULT_BRAND;
  const match = requested
    ? brands.find((brand) => brand.id === requested)
    : undefined;
  return match ?? brands.find((brand) => brand.id === 'canopy') ?? brands[0];
}

/** Resolve a known brand without treating one of its retired hosts as served. */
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

  // Self-host (CAN-7958): `BETTER_AUTH_URL`'s hostname is the install's own
  // host, trusted the way `request-origin.ts` already trusts it. Only that one
  // name; a `www.` variant or a service name needs
  // `CANOPY_WEB_ALLOW_UNKNOWN_HOST_DEFAULT=true`.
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

/**
 * A brand 404. On gateway ingress the proxy also forces a non-shared cache
 * policy, so `no-store` here is belt-and-braces. It is the only protection on
 * the env-switch backend host if that proxy policy is ever bypassed, and keeps
 * any other shared cache from storing a miss.
 */
function brandNotFound(): Response {
  return new Response('Not found', {
    status: 404,
    headers: { 'Cache-Control': 'no-store' },
  });
}

/**
 * The brand whose page sent `originHeader`, which must be exactly
 * `https://<brand host>`: no path, no port, not a loopback host. Every such
 * origin is in the CORS allowlist (`allowedClientOrigins`), so a brand is only
 * resolved for an origin the browser may read the response from. The
 * allowlist is wider (it also admits `BETTER_AUTH_URL`'s origin); an allowed
 * origin that is not a brand host resolves no brand.
 */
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

/** A brand page that sent a request, with its exact `https://<brand host>` origin. */
interface RequestingBrandPage {
  brand: WebBrandRuntime;
  origin: string;
}

function brandPageFromOrigin(origin: string): RequestingBrandPage | null {
  const brand = resolveBrandFromOrigin(origin);
  return brand ? { brand, origin } : null;
}

/**
 * The page that sent a shared backend API request: its brand and exact origin.
 * Browsers send `Origin` on every CORS request (fetch, EventSource) and every
 * non-GET/HEAD request, so a present `Origin` is authoritative: an unknown,
 * opaque (`null`), or non-exact one resolves none without consulting
 * `Referer`. Only no-cors GET/HEAD requests (`<img>`, download links) omit it;
 * for those the `Referer`'s origin is resolved the same way. The default
 * `strict-origin-when-cross-origin` policy still sends that origin
 * cross-origin; a `no-referrer` page resolves none.
 */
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

/**
 * Brand of the page that sent a shared backend API request
 * ({@link resolveRequestingBrandPage}); callers 404 when it resolves none.
 */
function resolveBrandFromRequestingPage(
  headerSource: Headers,
): WebBrandRuntime | null {
  return resolveRequestingBrandPage(headerSource)?.brand ?? null;
}

/**
 * Brand of the page that started an OAuth sign-in, from the `callbackURL` in
 * Better Auth's stored state. The client sends an absolute callback on the
 * page's own origin, and Better Auth's origin check admits only trusted
 * origins. Only an exact brand origin resolves, as for {@link
 * resolveBrandFromRequestingPage}; a relative or non-brand callback resolves
 * none.
 */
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

/**
 * Brand for an API request, or a 404. The env-switched backend host check uses
 * the first `X-Forwarded-Host` (falling back to Host); gateway ingress itself
 * is decided by `isBackendApiGatewayIngress`.
 */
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

  // The well-known capabilities document is identical for every brand and is a
  // public, unauthenticated advertisement, so it can be served for any known
  // brand namespace regardless of which brand owns the request host. Resolving
  // by namespace host-agnostically lets a desktop build reach
  // `/.well-known/<its-namespace>` even when it is pointed at a different
  // brand's cloud host, instead of 404ing on the brand mismatch and silently
  // breaking every well-known-gated flow (capability discovery, the enforced-
  // settings re-probe, etc.).
  const routeBrand = findBrandByNamespace(
    resolvedParams.brandNamespace,
    'wellKnownNamespace',
  );
  if (routeBrand) return routeBrand;

  // Namespace omitted or not a known brand: fall back to host-brand resolution
  // so a genuinely unknown namespace still 404s rather than silently serving.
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

/**
 * Whether a request that reads `headers()` reached the shared backend API host,
 * checked against the raw Host (unlike {@link requireBrandForRequest}, which
 * checks the env-switched backend host against the first `X-Forwarded-Host`,
 * falling back to Host).
 */
export function isSharedBackendApiHostHeaders(
  currentHeaders: Headers,
): boolean {
  return isSharedBackendApiRequest(
    currentHeaders,
    normalizeHost(currentHeaders.get('host')),
  );
}

/**
 * Brand for a page render, server action, route, or auth hook that reads
 * `headers()`, or null. Resolved from the raw Host, except on the shared
 * backend API host (the gateway forwards all of `/api/*`), where it comes from
 * the requesting page like {@link requireBrandForRequest}.
 */
export function resolveBrandForCurrentHeaders(
  currentHeaders: Headers,
): WebBrandRuntime | null {
  return isSharedBackendApiHostHeaders(currentHeaders)
    ? resolveBrandFromRequestingPage(currentHeaders)
    : resolveBrandFromHost(currentHeaders.get('host'));
}

/** {@link resolveBrandForCurrentHeaders} for the current request, or a 404. */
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
