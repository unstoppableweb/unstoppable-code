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

const COLOR_MODE_ICONS: Record<ColorMode, JSX.Element> = {
  light: <SunIcon size="sm" />,
  dark: <MoonIcon size="sm" />,
  system: <LaptopIcon size="sm" />,
};

const SCALES: readonly number[] = Array.from(
  { length: (UI_SCALE_MAX - UI_SCALE_MIN) / UI_SCALE_STEP + 1 },
  (_, index) => UI_SCALE_MIN + index * UI_SCALE_STEP,
);

const PREVIEW_PLATFORM: AppWindowPreviewPlatform =
  window.platform === 'win32'
    ? 'windows'
    : window.platform === 'linux'
      ? 'linux'
      : 'mac';

const MIRROR_AVAILABLE = appWindowMirrorAvailable();

function savePreference(patch: Partial<PreferencesData>): void {
  void window.api.savePreferences(patch).then(emitPreferencesUpdated);
}

export function DisplayTab(): JSX.Element {
  const [theme, setTheme] = useState<ThemeName>(readCurrentTheme);
  const [colorMode, setColorMode] = useState<ColorMode>(readCurrentColorMode);
  const [uiScale, setUiScale] = useState(readCurrentScale);
  const chatDetail = useChatDetailStore((state) => state.detail);
  const sidebarStyle = useLabsExperimentsStore(
    (state) =>
      state.snapshot?.experiments.find(
        (experiment) => experiment.id === 'sidebar',
      )?.enabled === true,
  );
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
    inFlightScaleRef.current = null;
    return window.api.onPreferencesSynced((preferences) => {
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

  const darkNow = readCurrentColorMode() === 'dark';

  return (
    <SettingsPage title="Appearance" dataTestId="settings-tab-display">
      <AppWindowPreview
        platform={PREVIEW_PLATFORM}
        scale={uiScale}
        chatDetail={chatDetail}
        mirror={
          MIRROR_AVAILABLE ? (
            <AppWindowMirror refreshKey={`${uiScale}:${sidebarStyle}`} />
          ) : undefined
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
