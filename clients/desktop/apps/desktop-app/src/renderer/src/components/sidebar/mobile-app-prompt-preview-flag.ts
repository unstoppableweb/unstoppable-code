export const MOBILE_APP_PROMPT_PREVIEW_STORAGE_KEY =
  'canopy.dev.mobileAppPrompt';

/**
 * Dev-only preview of the sidebar mobile-app prompt without its account
 * gates: it shows whatever the signed-in, activation and dismissal state, so
 * the prompt can be reviewed in a dev app that is not signed in. Closing it
 * still hides it, for the rest of the session. The brand must still declare
 * store listings (`CANOPY_BRAND=unstoppable-code`). Per-machine opt-in:
 *
 *   localStorage.setItem('canopy.dev.mobileAppPrompt', '1')
 *
 * Packaged builds never read it. Mirrors `header-states-page-flag.ts`.
 */
export function isMobileAppPromptPreviewEnabled(): boolean {
  if (window.devInfo?.isDev !== true) return false;
  return (
    window.localStorage.getItem(MOBILE_APP_PROMPT_PREVIEW_STORAGE_KEY) === '1'
  );
}
