export const ICON_SIZE_PX = Object.freeze({
  xs: 12,
  sm: 14,
  md: 16,
  lg: 18,
  xl: 20,
  '2xl': 24,
});

export type IconSize = keyof typeof ICON_SIZE_PX;

export const DEFAULT_ICON_SIZE: IconSize = 'sm';

const ICON_SIZE_NAMES: ReadonlySet<string> = new Set(Object.keys(ICON_SIZE_PX));

export function isIconSize(value: unknown): value is IconSize {
  return typeof value === 'string' && ICON_SIZE_NAMES.has(value);
}

const LUCIDE_TIER_PX: ReadonlySet<number> = new Set([14, 20]);

export function resolveIconSize(size: IconSize): {
  px: number;
  exactSize: boolean;
} {
  const px = ICON_SIZE_PX[size];
  return { px, exactSize: !LUCIDE_TIER_PX.has(px) };
}
