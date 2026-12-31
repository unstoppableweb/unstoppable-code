export const DESKTOP_MARKETPLACE_SOURCE_TYPE = 'desktop';

export interface DesktopMarketplaceSourceSpec {
  type: typeof DESKTOP_MARKETPLACE_SOURCE_TYPE;
  deviceLabel: string;
}

export function isDesktopMarketplaceSourceSpec(
  value: unknown,
): value is DesktopMarketplaceSourceSpec {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === DESKTOP_MARKETPLACE_SOURCE_TYPE
  );
}
