/** The preference marker a finished first run leaves (`onboardingCompleted`). */
export const FIRST_RUN_IMPORT_MARKER = 'first-run-import-v0';

/**
 * Record that first run is done, once, with any other markers it earned in
 * the same save (`also`: bot-first onboarding's, CAN-10444).
 */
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

/**
 * The marker a finished bot-first onboarding adds to the same
 * `onboardingCompleted` list (CAN-10439). Home starts on the bot for a
 * profile that has it (CAN-10441). Check for it by value: today's first run
 * adds its own marker to the same list.
 */
export const BOT_FIRST_ONBOARDING_MARKER = 'bot-first-v1';
