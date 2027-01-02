import type {
  BrandDefaultThemeDefinition,
  BrandThemeDefinition,
  BrandThemeModeTokens,
  BrandThemeTokenName,
  DesktopBrandRuntime,
} from './brand';

type ThemeColorTable =
  | 'primitives'
  | 'semantic'
  | 'displayP3'
  | 'cssBindings'
  | 'displayP3CssBindings';

type ThemeTokens = Pick<BrandThemeModeTokens, BrandThemeTokenName>;

type DesktopBrand = Omit<DesktopBrandRuntime, 'theme'> & {
  theme: Omit<BrandThemeDefinition, 'default'> & {
    default: Omit<BrandDefaultThemeDefinition, 'light' | 'dark'> & {
      light: ThemeTokens;
      dark: ThemeTokens;
    };
  };
};

export const BRAND: DesktopBrand;
export const BRAND_THEME_COLOR_TABLES: Record<
  'light' | 'dark',
  Pick<BrandThemeModeTokens, ThemeColorTable>
>;
declare const _default: DesktopBrand;
export default _default;
