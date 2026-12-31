export const CHANGE_REVIEW_PAGE_STORAGE_KEY = 'canopy.dev.changeReviewPage';

export function isChangeReviewPageEnabled(): boolean {
  if (__CANOPY_E2E__) return true;
  if (window.devInfo?.isDev !== true) return false;
  try {
    return window.localStorage.getItem(CHANGE_REVIEW_PAGE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}
