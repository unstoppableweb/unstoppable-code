export const MESSAGE_BUBBLE_STATES_PAGE_STORAGE_KEY =
  'canopy.dev.messageBubbleStatesPage';

export function isMessageBubbleStatesPageEnabled(): boolean {
  if (__CANOPY_E2E__) return true;
  if (window.devInfo?.isDev !== true) return false;
  try {
    return (
      window.localStorage.getItem(MESSAGE_BUBBLE_STATES_PAGE_STORAGE_KEY) ===
      '1'
    );
  } catch {
    return false;
  }
}
