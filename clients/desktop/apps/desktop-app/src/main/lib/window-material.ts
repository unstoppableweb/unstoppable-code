import { nativeTheme, type BrowserWindow } from 'electron';
import type { ColorMode, ThemeName } from '@canopy/desktop-shared/types';
import themeRecipes from '@canopy/ui-shared/styles/theme-recipes.json';

export type NativeThemeSource = 'light' | 'dark' | 'system';

export function getNativeThemeSource(colorMode: ColorMode): NativeThemeSource {
  return colorMode;
}

export function getMainWindowStartupBackgroundColor(
  theme: ThemeName,
  shouldUseDarkColors: boolean,
): string {
  return (themeRecipes[theme] ?? themeRecipes.default).base[
    shouldUseDarkColors ? 'dark' : 'light'
  ];
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
let primaryWindowBackground: string | null = null;

export function getAppWindowBackgroundColor(): string {
  return (
    primaryWindowBackground ??
    getMainWindowStartupBackgroundColor(
      'default',
      nativeTheme.shouldUseDarkColors,
    )
  );
}

export function trackAppWindowBackground(
  window: BrowserWindow,
  options: { readonly primary?: boolean } = {},
): void {
  window.webContents.on(
    'did-change-theme-color',
    (_event, color: string | null): void => {
      if (color === null || !HEX_COLOR.test(color) || window.isDestroyed()) {
        return;
      }
      window.setBackgroundColor(color);
      if (options.primary === true) primaryWindowBackground = color;
    },
  );
}
