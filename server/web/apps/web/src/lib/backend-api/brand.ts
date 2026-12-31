import { backendApiBase } from './base';

export const DEFAULT_BRAND_API_NAMESPACE = 'desktop-app';

interface BrandApiNamespaceSource {
  web: { apiNamespace: string };
}

export function brandBackendBase(
  brand: BrandApiNamespaceSource | null | undefined,
): string {
  return `${backendApiBase()}${brandApiPath(brand)}`;
}

export function brandApiPath(
  brand: BrandApiNamespaceSource | null | undefined,
): string {
  return `/v1/${brand?.web.apiNamespace ?? DEFAULT_BRAND_API_NAMESPACE}`;
}
