export type LayoutTier = 'phone' | 'tablet' | 'desktop';

export const PHONE_MAX_WIDTH_PX = 639;

export const TABLET_MAX_WIDTH_PX = 1023;

export const PHONE_MEDIA_QUERY = `(max-width: ${PHONE_MAX_WIDTH_PX}px)`;

export const MOBILE_MEDIA_QUERY = `(max-width: ${TABLET_MAX_WIDTH_PX}px)`;

export const DEFAULT_LAYOUT_TIER: LayoutTier = 'desktop';

export function isMobileLayoutTier(tier: LayoutTier): boolean {
  return tier !== 'desktop';
}

export function isPhoneLayoutTier(tier: LayoutTier): boolean {
  return tier === 'phone';
}
