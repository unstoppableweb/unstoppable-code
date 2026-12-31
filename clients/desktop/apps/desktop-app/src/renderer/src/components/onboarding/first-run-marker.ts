export const FIRST_RUN_IMPORT_MARKER = 'first-run-import-v0';

export async function markFirstRunDone(
  also: readonly string[] = [],
): Promise<void> {
  const prefs = await window.api.loadPreferences();
  const prior = Array.isArray(prefs.onboardingCompleted)
    ? prefs.onboardingCompleted
    : [];
  const missing = [FIRST_RUN_IMPORT_MARKER, ...also].filter(
    (marker, at, all) => !prior.includes(marker) && all.indexOf(marker) === at,
  );
  if (missing.length > 0) {
    await window.api.savePreferences({
      onboardingCompleted: [...prior, ...missing],
    });
  }
}

export const BOT_FIRST_ONBOARDING_MARKER = 'bot-first-v1';
