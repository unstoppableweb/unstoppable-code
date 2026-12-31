import { useCallback, useSyncExternalStore } from 'react';
import {
  isGitHubStarPromptAvailable,
  type GitHubStarPromptStore,
} from '@canopy/app-state';
import { readRemoteControlContext } from '@/stores/remoteControlStore';
import { useGitHubCliStatus } from './useGitHubCliStatus';

const NO_STORE_SUBSCRIPTION = (): (() => void) => () => undefined;

export function useGitHubStarPromptLogin(
  store: GitHubStarPromptStore | null,
): string | null {
  const local = readRemoteControlContext().mode === 'local';
  const subscribe = useCallback(
    (listener: () => void): (() => void) =>
      store === null ? (): void => undefined : store.subscribe(listener),
    [store],
  );
  const available = useSyncExternalStore(
    store === null ? NO_STORE_SUBSCRIPTION : subscribe,
    () => store !== null && isGitHubStarPromptAvailable(store.getState()),
    () => false,
  );
  const status = useGitHubCliStatus(0, local && available);
  return local && status?.authenticated ? status.username : null;
}
