'use client';

import { createGitHubStarPromptStore } from '@canopy/app-state';
import {
  mergeGitHubStarPromptRecords,
  normalizeGitHubStarPromptRecord,
  type GitHubStarPromptRecord,
} from '@canopy/protocol/onboarding';
import { clientLoggerFor } from '@/lib/client-logger';

export const WEB_GITHUB_STAR_PROMPT_STORAGE_PREFIX =
  'web.github-star-prompt.v1:';
const log = clientLoggerFor('github-star-prompt');

/**
 * Account-bound writer for the GitHub star prompt (CAN-5604). Web Locks
 * serialize the read/merge/write across tabs. Counts stay in this browser.
 */
export function createWebGitHubStarPromptScope(accountKey: string) {
  const key =
    WEB_GITHUB_STAR_PROMPT_STORAGE_PREFIX + encodeURIComponent(accountKey);
  let active = false;
  function checkActive(): void {
    if (!active) throw new Error('GitHub star prompt account scope ended.');
  }
  function read(): { record: GitHubStarPromptRecord; persisted: boolean } {
    checkActive();
    // Without a cross-tab writer lock, never claim coordinated persistence.
    if (navigator.locks === undefined)
      throw new Error('Browser storage coordination is unavailable.');
    const raw = localStorage.getItem(key);
    if (raw === null)
      return { record: { version: 1, promptsSent: 0 }, persisted: false };
    const record = normalizeGitHubStarPromptRecord(JSON.parse(raw));
    if (!record) throw new Error('Invalid GitHub star prompt storage.');
    return { record, persisted: true };
  }
  const store = createGitHubStarPromptStore({
    load: async () => read(),
    save: async (incoming) => {
      checkActive();
      if (navigator.locks === undefined)
        throw new Error('Browser storage coordination is unavailable.');
      return navigator.locks.request(key, () => {
        checkActive();
        const current = read().record;
        const merged = mergeGitHubStarPromptRecords(current, incoming);
        localStorage.setItem(key, JSON.stringify(merged));
        return merged;
      });
    },
    onError: (_error, operation) => {
      if (active)
        log.warn('GitHub star prompt persistence failed', { operation });
    },
  });
  const onStorage = (event: StorageEvent): void => {
    // A null key means site data was cleared. The re-read loads the default,
    // which merges under this tab's record by maximum, so an open tab keeps
    // its count and its next write restores it; only a fresh load starts over.
    if (event.key !== key && event.key !== null) return;
    if (event.newValue !== null) {
      try {
        const incoming = normalizeGitHubStarPromptRecord(
          JSON.parse(event.newValue),
        );
        if (incoming) store.getState().reconcile(incoming);
      } catch {
        /* The authoritative re-read below sets the error state. */
      }
    }
    // Re-read under the same ordering queue. Corrupt or unavailable storage
    // makes hydration error/hidden instead of replacing it with defaults.
    void store.getState().hydrate();
  };
  const onFocus = (): void => {
    void store.getState().hydrate();
  };
  return {
    store,
    start(): () => void {
      active = true;
      window.addEventListener('storage', onStorage);
      window.addEventListener('focus', onFocus);
      void store.getState().hydrate();
      return () => {
        active = false;
        window.removeEventListener('storage', onStorage);
        window.removeEventListener('focus', onFocus);
      };
    },
  };
}
