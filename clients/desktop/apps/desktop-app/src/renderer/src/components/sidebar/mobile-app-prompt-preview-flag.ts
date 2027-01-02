export const MOBILE_APP_PROMPT_PREVIEW_STORAGE_KEY =
  'canopy.dev.mobileAppPrompt';

export function isMobileAppPromptPreviewEnabled(): boolean {
  if (window.devInfo?.isDev !== true) return false;
  return (
    window.localStorage.getItem(MOBILE_APP_PROMPT_PREVIEW_STORAGE_KEY) === '1'
  );
}
