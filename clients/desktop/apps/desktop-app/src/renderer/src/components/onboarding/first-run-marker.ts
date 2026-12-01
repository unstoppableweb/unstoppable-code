/** The preference marker a finished first run leaves (`onboardingCompleted`). */
export const FIRST_RUN_IMPORT_MARKER = 'first-run-import-v0';

/** Record that first run is done, once. */
export async function markFirstRunDone(): Promise<void> {
  const prefs = await window.api.loadPreferences();
  const prior = Array.isArray(prefs.onboardingCompleted)
    ? prefs.onboardingCompleted
    : [];
  if (!prior.includes(FIRST_RUN_IMPORT_MARKER)) {
    await window.api.savePreferences({
      onboardingCompleted: [...prior, FIRST_RUN_IMPORT_MARKER],
    });
  }
}
