export const HEADER_STATES_PAGE_STORAGE_KEY = 'canopy.dev.headerStatesPage';

export function isHeaderStatesPageEnabled(): boolean {
  if (__CANOPY_E2E__) return true;
  if (window.devInfo?.isDev !== true) return false;
  try {
    return window.localStorage.getItem(HEADER_STATES_PAGE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}
