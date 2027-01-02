import { chatStoreApi } from './store-ref';

export const blockedPersistenceKeys = new Set<string>();

let verifyStreamingTabsTimeout: ReturnType<typeof setTimeout> | null = null;

export function scheduleStreamingVerification(): void {
  if (verifyStreamingTabsTimeout !== null) {
    clearTimeout(verifyStreamingTabsTimeout);
  }
  verifyStreamingTabsTimeout = setTimeout(() => {
    verifyStreamingTabsTimeout = null;
    void chatStoreApi().getState().verifyStreamingTabs();
  }, 3000);
}
