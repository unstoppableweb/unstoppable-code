export const LEGACY_CAPTURE_THEME_STORAGE_KEY = 'theme';
export function captureColorSchemeOptions(env = process.env) {
  const colorMode = env.CANOPY_E2E_CAPTURE_COLOR_MODE;
  return colorMode === 'light' || colorMode === 'dark'
    ? { colorScheme: colorMode }
    : {};
}

function assertBrandId(brandId) {
  if (typeof brandId !== 'string' || brandId.length === 0) {
    throw new Error(
      'captureMode: brandId is required and must be the brand the server ' +
        'under test serves (e.g. startRemoteControlWebServer(...).brandId). Seeding ' +
        'a guessed brand writes a storage key the app never reads.',
    );
  }
  return brandId;
}

export function captureThemeInitScript(env = process.env, brandId) {
  const colorMode = env.CANOPY_E2E_CAPTURE_COLOR_MODE;
  if (colorMode !== 'light' && colorMode !== 'dark') return null;
  return {
    storageKey: `${assertBrandId(brandId)}-theme`,
    legacyStorageKey: LEGACY_CAPTURE_THEME_STORAGE_KEY,
    theme: colorMode,
  };
}

export async function seedCaptureTheme(context, env = process.env, brandId) {
  assertBrandId(brandId);
  const themeInit = captureThemeInitScript(env, brandId);
  if (!themeInit) return;
  await context.addInitScript(({ storageKey, legacyStorageKey, theme }) => {
    window.localStorage.setItem(storageKey, theme);
    window.localStorage.setItem(legacyStorageKey, theme);
  }, themeInit);
}
