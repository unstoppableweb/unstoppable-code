import { backendApiBase } from './base';

/** Brand namespace used when no brand has resolved yet. */
export const DEFAULT_BRAND_API_NAMESPACE = 'desktop-app';

interface BrandApiNamespaceSource {
  web: { apiNamespace: string };
}

/**
 * Brand-namespaced backend base — the web-side composer for what
 * `buildBrandPathPrefix(brand).api` returns in `@canopy/protocol`.
 *
 * `packages/protocol` stays untouched: it is a pure wire contract that cannot
 * know about the split-deployment prefix, and only `apps/web` needs the
 * prefixed form. Thirteen call sites used to duplicate the
 * `'/api/v1/desktop-app'` fallback literal; they all go through here now.
 */
export function brandBackendBase(
  brand: BrandApiNamespaceSource | null | undefined,
): string {
  return `${backendApiBase()}${brandApiPath(brand)}`;
}

/** The brand-namespaced API path below the backend base (`/v1/<namespace>`). */
export function brandApiPath(
  brand: BrandApiNamespaceSource | null | undefined,
): string {
  return `/v1/${brand?.web.apiNamespace ?? DEFAULT_BRAND_API_NAMESPACE}`;
}
