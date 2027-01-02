import type {
  ColorMode,
  PreferencesData,
  ScrollbarBehavior,
  ThemeName,
} from '@canopy/desktop-shared/types';
import { buildBrandDefaultThemeCss } from '@canopy/protocol/brand';
import { resolveTokenHex } from '@canopy/ui-shared/lib/token-color';
import { brand } from '@/lib/brand';
import { readUiZoomFactor } from '@/lib/ui-zoom-factor';

const BRAND_DEFAULT_THEME_STYLE_ID = 'brand-default-theme';
const SYSTEM_DARK_MODE_QUERY = '(prefers-color-scheme: dark)';

let activeSystemColorScheme:
  | {
      mediaQuery: MediaQueryList;
      listener: (event: MediaQueryListEvent) => void;
    }
  | undefined;

function publishWindowSurfaceColor(): void {
  const color = resolveTokenHex(document.documentElement, '--bg-sidebar');
  if (color === null) return;
  const existing = document.querySelector('meta[name="theme-color"]');
  const meta =
    existing instanceof HTMLMetaElement
      ? existing
      : document.head.appendChild(document.createElement('meta'));
  meta.name = 'theme-color';
  if (meta.content !== color) meta.content = color;
}

function applyResolvedColorMode(isDark: boolean): void {
  document.documentElement.classList.toggle('dark', isDark);
  publishWindowSurfaceColor();
}

function stopFollowingSystemColorScheme(): void {
  if (!activeSystemColorScheme) return;
  activeSystemColorScheme.mediaQuery.removeEventListener(
    'change',
    activeSystemColorScheme.listener,
  );
  activeSystemColorScheme = undefined;
}

function applyColorMode(colorMode: ColorMode): void {
  stopFollowingSystemColorScheme();

  if (
    colorMode !== 'system' ||
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    applyResolvedColorMode(colorMode === 'dark');
    return;
  }

  const mediaQuery = window.matchMedia(SYSTEM_DARK_MODE_QUERY);
  const listener = (event: MediaQueryListEvent): void => {
    if (activeSystemColorScheme?.listener !== listener) return;
    applyResolvedColorMode(event.matches);
  };
  applyResolvedColorMode(mediaQuery.matches);
  mediaQuery.addEventListener('change', listener);
  activeSystemColorScheme = { mediaQuery, listener };
}

export function installBrandDefaultTheme(): void {
  if (typeof document === 'undefined') return;

  const css = buildBrandDefaultThemeCss(brand.theme.default);
  const existing = document.getElementById(BRAND_DEFAULT_THEME_STYLE_ID);
  if (existing instanceof HTMLStyleElement) {
    if (existing.textContent !== css) existing.textContent = css;
    return;
  }

  const style = document.createElement('style');
  style.id = BRAND_DEFAULT_THEME_STYLE_ID;
  style.textContent = css;
  document.head.appendChild(style);
}

export function applyTheme(theme: ThemeName, colorMode: ColorMode): void {
  installBrandDefaultTheme();
  const html = document.documentElement;
  if (theme === 'default') {
    html.removeAttribute('data-theme');
  } else {
    html.setAttribute('data-theme', theme);
  }
  applyColorMode(colorMode);
}

const UI_SCALE_ATTRIBUTE = 'data-ui-scale';
const UI_ZOOM_PROPERTY = '--ui-zoom';
const BORDER_HAIRLINE_PROPERTY = '--border-hairline';

let devicePixelRatioWatch:
  | { mediaQuery: MediaQueryList; listener: () => void }
  | undefined;

function publishUiZoomMetrics(options: { syncScaleAttribute: boolean }): void {
  const html = document.documentElement;
  const zoom = readUiZoomFactor();
  html.style.setProperty(UI_ZOOM_PROPERTY, String(zoom));
  const devicePixelRatio = window.devicePixelRatio;
  if (Number.isFinite(devicePixelRatio) && devicePixelRatio > 0) {
    html.style.setProperty(
      BORDER_HAIRLINE_PROPERTY,
      `${1 / devicePixelRatio}px`,
    );
  }
  if (options.syncScaleAttribute) {
    html.setAttribute(UI_SCALE_ATTRIBUTE, String(Math.round(zoom * 100)));
  }
}

function watchDevicePixelRatio(): void {
  if (typeof window.matchMedia !== 'function') return;
  if (devicePixelRatioWatch) {
    devicePixelRatioWatch.mediaQuery.removeEventListener(
      'change',
      devicePixelRatioWatch.listener,
    );
    devicePixelRatioWatch = undefined;
  }
  const mediaQuery = window.matchMedia(
    `(resolution: ${window.devicePixelRatio}dppx)`,
  );
  const listener = (): void => {
    if (devicePixelRatioWatch?.listener !== listener) return;
    publishUiZoomMetrics({ syncScaleAttribute: true });
    watchDevicePixelRatio();
  };
  mediaQuery.addEventListener('change', listener);
  devicePixelRatioWatch = { mediaQuery, listener };
}

export function installUiZoomMetrics(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  publishUiZoomMetrics({ syncScaleAttribute: true });
  if (!devicePixelRatioWatch) watchDevicePixelRatio();
}

export function applyUiScale(scale: number): void {
  document.documentElement.setAttribute(UI_SCALE_ATTRIBUTE, String(scale));
  publishUiZoomMetrics({ syncScaleAttribute: false });
  if (!devicePixelRatioWatch) watchDevicePixelRatio();
}

export function applyScrollbarBehavior(
  behavior: ScrollbarBehavior | undefined,
): void {
  document.documentElement.setAttribute(
    'data-scrollbar-behavior',
    behavior ?? 'system',
  );
}

export function applyChatWidth(width: PreferencesData['chatWidth']): void {
  for (const name of ['--chat-reading-width', '--chat-composer-shell-width']) {
    if (width === 'full')
      document.documentElement.style.setProperty(name, '100%');
    else document.documentElement.style.removeProperty(name);
  }
}

export function applyDisplayPreferences(
  preferences: Pick<
    PreferencesData,
    | 'theme'
    | 'colorMode'
    | 'sidebarAppearance'
    | 'scrollbarBehavior'
    | 'uiScale'
    | 'chatWidth'
  >,
): void {
  applyTheme(preferences.theme, preferences.colorMode);
  applyScrollbarBehavior(preferences.scrollbarBehavior);
  applyUiScale(preferences.uiScale);
  applyChatWidth(preferences.chatWidth);
}
