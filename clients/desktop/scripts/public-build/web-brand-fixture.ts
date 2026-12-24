// Jest-only host data for shared settings tests in the desktop source export.
import { BRAND, BRAND_THEME_COLOR_TABLES } from '@canopy/brand/current';
import type { WebBrandRuntime } from '@canopy/protocol/brand';

const defaultTheme = BRAND.theme.default;

export const WEB_BRANDS = [
  {
    ...BRAND,
    theme: {
      ...BRAND.theme,
      default: {
        ...defaultTheme,
        light: { ...defaultTheme.light, ...BRAND_THEME_COLOR_TABLES.light },
        dark: { ...defaultTheme.dark, ...BRAND_THEME_COLOR_TABLES.dark },
      },
    },
    assets: {
      logoSvgUrl: `/brand/${BRAND.id}/logo.svg`,
      logoSvgContent: BRAND.assets.logoSvg,
      appIconPngUrl: `/brand/${BRAND.id}/icon.png`,
      webIconPngUrl: `/brand/${BRAND.id}/web-icon.png`,
    },
  },
] satisfies readonly WebBrandRuntime[];
