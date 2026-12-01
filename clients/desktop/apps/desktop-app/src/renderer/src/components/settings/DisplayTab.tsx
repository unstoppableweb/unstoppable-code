import { type JSX, useEffect, useRef, useState } from 'react';
import {
  THEME_NAMES,
  COLOR_MODES,
  type PreferencesData,
  type ThemeName,
  type ColorMode,
} from '@canopy/desktop-shared/types';
import {
  UI_SCALE_MAX,
  UI_SCALE_MIN,
  UI_SCALE_STEP,
} from '@canopy/desktop-shared/lib/ui-scale';
import { applyTheme, applyUiScale } from '@/lib/theme';
import { brand } from '@/lib/brand';
import { emitPreferencesUpdated } from '@/lib/preferences-events';
import { ThemeSwatchDot } from './ThemeSwatchDot';
import { AppWindowMirror, appWindowMirrorAvailable } from './AppWindowMirror';
import {
  AppWindowPreview,
  type AppWindowPreviewPlatform,
  SettingsSelect,
} from '@canopy/ui-shared/components';
import {
  LaptopIcon,
  MoonIcon,
  SunIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { useChatDetailStore } from '@/stores/chatDetailStore';
import { useLabsExperimentsStore } from '@/stores/labsExperimentsStore';
import { SettingsGroup, SettingsPage, SettingsRow } from './SettingsLayout';
import { ChatDetailSettingsRow } from './ChatDetailSettingsRow';
import { SidebarStyleSettingsRow } from './SidebarStyleSettingsRow';

type ResolvedColorMode = Exclude<ColorMode, 'system'>;

function readCurrentColorMode(): ResolvedColorMode {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

const VALID_THEME_SET = new Set<string>(THEME_NAMES);

function isThemeName(value: string): value is ThemeName {
  return VALID_THEME_SET.has(value);
}

function readCurrentTheme(): ThemeName {
  const attr = document.documentElement.getAttribute('data-theme');
  if (attr && isThemeName(attr)) return attr;
  return 'default';
}

function readCurrentScale(): number {
  const attr = document.documentElement.getAttribute('data-ui-scale');
  if (attr) {
    const n = Number(attr);
    if (n >= UI_SCALE_MIN && n <= UI_SCALE_MAX) return n;
  }
  return 100;
}

/** Theme names in the picker. The default theme's name is the brand's. */
const THEME_LABELS: Record<ThemeName, string> = {
  default: brand.theme.default.label,
  unstoppable: 'Cobalt',
  dusk: 'Dusk',
  lime: 'Lime',
  ocean: 'Ocean',
  retro: 'Retro',
  neo: 'Neo',
  forest: 'Forest',
};

const COLOR_MODE_LABELS: Record<ColorMode, string> = {
  light: 'Light',
  dark: 'Dark',
  system: 'System',
};

/** Each color mode's glyph, before its name in the dropdown. */
const COLOR_MODE_ICONS: Record<ColorMode, JSX.Element> = {
  light: <SunIcon size="sm" />,
  dark: <MoonIcon size="sm" />,
  system: <LaptopIcon size="sm" />,
};

/**
 * Every size the shared range offers: the same range and grid as the View
 * menu's zoom items and `normalizePreferences`.
 */
const SCALES: readonly number[] = Array.from(
  { length: (UI_SCALE_MAX - UI_SCALE_MIN) / UI_SCALE_STEP + 1 },
  (_, index) => UI_SCALE_MIN + index * UI_SCALE_STEP,
);

/** The window controls the preview draws: this computer's own. */
const PREVIEW_PLATFORM: AppWindowPreviewPlatform =
  window.platform === 'win32'
    ? 'windows'
    : window.platform === 'linux'
      ? 'linux'
      : 'mac';

/** Read once: the app shell is mounted before Settings can open. */
const MIRROR_AVAILABLE = appWindowMirrorAvailable();

function savePreference(patch: Partial<PreferencesData>): void {
  void window.api.savePreferences(patch).then(emitPreferencesUpdated);
}

/**
 * Settings → Appearance: color mode, theme, interface scale, chat detail and
 * sidebar style, each one dropdown in its row, under the app in a window that
 * changes with them (design decision, 2026-11-25).
 */
export function DisplayTab(): JSX.Element {
  const [theme, setTheme] = useState<ThemeName>(readCurrentTheme);
  const [colorMode, setColorMode] = useState<ColorMode>(readCurrentColorMode);
  const [uiScale, setUiScale] = useState(readCurrentScale);
  const chatDetail = useChatDetailStore((state) => state.detail);
  // The sidebar style is a Labs experiment: the preview copies the sidebar
  // again when it flips.
  const sidebarStyle = useLabsExperimentsStore(
    (state) =>
      state.snapshot?.experiments.find(
        (experiment) => experiment.id === 'sidebar',
      )?.enabled === true,
  );
  // Newest `uiScale` this component wrote and has not seen echoed back.
  const inFlightScaleRef = useRef<number | null>(null);

  useEffect(() => {
    void window.api.loadPreferences().then((prefs) => {
      setTheme(prefs.theme);
      setColorMode(prefs.colorMode);
      setUiScale(prefs.uiScale);
      applyTheme(prefs.theme, prefs.colorMode);
      applyUiScale(prefs.uiScale);
    });
  }, []);

  useEffect(() => {
    if (typeof window.api.onPreferencesSynced !== 'function') {
      return undefined;
    }
    // The tiles are not the only writer of `uiScale`: the View menu's Zoom
    // In / Zoom Out / Actual Size items and ⌘+ / ⌘− step the same
    // preference, and main broadcasts every save. Without this the row would
    // keep showing the value it loaded on mount while the window around it
    // was already zoomed. `applyUiScale` is not called here: the broadcast
    // follows a commit that main has already applied to every window, and
    // the renderer's own zoom watcher republishes `data-ui-scale` from it.
    //
    // An echo that arrived while a kept Settings page was hidden was not
    // heard: nothing is waited for when the page listens again.
    inFlightScaleRef.current = null;
    return window.api.onPreferencesSynced((preferences) => {
      // An echo of our own in-flight write must not fight the latest
      // choice. Every choice saves, main commits saves one at a time and
      // broadcasts each back, so choosing 100 then 130 produces a stream of
      // older values while the chosen one is already past them. Ignore
      // broadcasts until one carries the newest value we wrote: that one
      // means main has caught up, and anything after it is an outside
      // change. A lost save re-arms the gate on the next choice.
      if (inFlightScaleRef.current !== null) {
        if (preferences.uiScale === inFlightScaleRef.current) {
          inFlightScaleRef.current = null;
        }
        return;
      }
      setUiScale(preferences.uiScale);
    });
  }, []);

  function handleThemeChange(next: ThemeName): void {
    setTheme(next);
    applyTheme(next, colorMode);
    savePreference({ theme: next });
  }

  function handleColorModeChange(next: ColorMode): void {
    setColorMode(next);
    applyTheme(theme, next);
    savePreference({ colorMode: next });
  }

  function handleScaleChange(next: number): void {
    inFlightScaleRef.current = next;
    setUiScale(next);
    applyUiScale(next);
    savePreference({ uiScale: next });
  }

  // Read at render: a color mode change re-renders this page, and System
  // resolves to whichever mode the page is in now.
  const darkNow = readCurrentColorMode() === 'dark';

  return (
    <SettingsPage title="Appearance" dataTestId="settings-tab-display">
      {/* The app in a window with this system's controls, changing as the
          rows under it change. */}
      <AppWindowPreview
        platform={PREVIEW_PLATFORM}
        scale={uiScale}
        chatDetail={chatDetail}
        // The picture is the app's own window, copied from under Settings;
        // a surface with no app shell (a lab) keeps the built-in drawing.
        mirror={
          MIRROR_AVAILABLE ? (
            <AppWindowMirror refreshKey={`${uiScale}:${sidebarStyle}`} />
          ) : undefined
        }
        // System follows the computer, so the picture shows both: light on
        // one half, dark on the other, each in the chosen theme.
        split={
          colorMode === 'system'
            ? {
                scope: (mode) => ({
                  'data-color-scope': mode,
                  ...(theme === 'default' ? {} : { 'data-theme': theme }),
                }),
              }
            : undefined
        }
      />
      <SettingsGroup>
        <SettingsRow
          label="Color mode"
          dataTestId="settings-color-mode-row"
          control={
            <SettingsSelect<ColorMode>
              aria-label="Color mode"
              value={colorMode}
              onValueChange={handleColorModeChange}
              data-testid="settings-color-mode-select"
              options={COLOR_MODES.map((mode) => ({
                value: mode,
                label: COLOR_MODE_LABELS[mode],
                preview: COLOR_MODE_ICONS[mode],
                testId: `color-mode-${mode}`,
              }))}
            />
          }
        />
        <SettingsRow
          label="Theme"
          dataTestId="settings-theme-row"
          control={
            <SettingsSelect
              aria-label="Theme"
              value={theme}
              onValueChange={(value) => {
                const next = THEME_NAMES.find((name) => name === value);
                if (next) handleThemeChange(next);
              }}
              data-testid="settings-theme-select"
              options={THEME_NAMES.map((name) => ({
                value: name,
                label: THEME_LABELS[name],
                preview:
                  // The default theme is the page without `data-theme`, so
                  // it has no scope to read: its dot is the brand's swatch.
                  name === 'default' ? (
                    <ThemeSwatchDot
                      color={
                        brand.theme.default.swatch[darkNow ? 'dark' : 'light']
                          .accent
                      }
                    />
                  ) : (
                    <ThemeSwatchDot theme={name} dark={darkNow} />
                  ),
                testId: `theme-swatch-${name}`,
              }))}
            />
          }
        />
        <SettingsRow
          label="Interface scale"
          dataTestId="settings-ui-scale-row"
          control={
            <SettingsSelect
              aria-label="Interface scale"
              value={String(uiScale)}
              onValueChange={(value) => handleScaleChange(Number(value))}
              data-testid="settings-ui-scale-select"
              options={SCALES.map((scale) => ({
                value: String(scale),
                label: `${scale}%`,
                testId: `settings-ui-scale-option-${scale}`,
              }))}
            />
          }
        />
        <ChatDetailSettingsRow />
        <SidebarStyleSettingsRow />
      </SettingsGroup>
    </SettingsPage>
  );
}
