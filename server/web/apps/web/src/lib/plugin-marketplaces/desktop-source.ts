/**
 * A desktop's private marketplace of uploaded plugins (CAN-6176 D13). Its
 * plugins arrive by upload from that desktop, never by fetch, so a sync
 * without an uploaded snapshot is refused.
 */
export const DESKTOP_MARKETPLACE_SOURCE_TYPE = 'desktop';

export interface DesktopMarketplaceSourceSpec {
  type: typeof DESKTOP_MARKETPLACE_SOURCE_TYPE;
  /** The desktop key's own name, read on the server; never client input. */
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
