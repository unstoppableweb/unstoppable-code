import {
  createGitHubStarPromptStore,
  type GitHubStarPromptStore,
} from '@canopy/app-state';
import { normalizeGitHubStarPromptRecord } from '@canopy/protocol/onboarding';
import { getBrandSourceRepository } from './brand';
import { isExternalBrowserOpenAvailable } from './remote-control/in-app-browser-availability';
import { reportRendererConsoleError } from './renderer-error-logging';

let store: GitHubStarPromptStore | null = null;

export function getGitHubStarPromptStore(): GitHubStarPromptStore | null {
  if (store !== null) return store;
  if (getBrandSourceRepository() === null) return null;
  if (!isExternalBrowserOpenAvailable()) return null;
  let initialized = false;
  const scope = createGitHubStarPromptStore({
    load: async () => {
      const prefs = await window.api.loadPreferences();
      if (prefs.__error)
        throw new Error('Unable to read GitHub star prompt preferences.');
      const record = normalizeGitHubStarPromptRecord(prefs.githubStarPrompt);
      if (!record)
        throw new Error('GitHub star prompt preferences are unavailable.');
      return { record, persisted: initialized };
    },
    save: async (record) => {
      const prefs = await window.api.savePreferences({
        githubStarPrompt: record,
      });
      const stored = normalizeGitHubStarPromptRecord(prefs.githubStarPrompt);
      if (!stored)
        throw new Error('GitHub star prompt preferences were not saved.');
      initialized = true;
      return stored;
    },
    onError: (_error, operation) =>
      reportRendererConsoleError('GitHub star prompt persistence failed', {
        operation,
      }),
  });
  store = scope;
  window.api.onPreferencesSynced?.((prefs) => {
    const record = normalizeGitHubStarPromptRecord(prefs.githubStarPrompt);
    if (record) {
      initialized = true;
      scope.getState().reconcile(record);
      void scope.getState().hydrate();
    }
  });
  window.addEventListener('focus', () => {
    void scope.getState().hydrate();
  });
  void scope.getState().hydrate();
  return scope;
}
