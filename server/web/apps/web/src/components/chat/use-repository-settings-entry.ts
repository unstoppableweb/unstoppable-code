'use client';

// ---------------------------------------------------------------------------
// How a GitHub round-trip started from the Repository settings tab lands back
// on it (REG-3021). Reconnect and Install leave the page for GitHub; the page
// they return to carries `repositorySettings=<project id>` (see
// `repository-settings-param.ts`). With the Cloud Git gate on, this opens
// that project's settings on the Repository tab and removes only that
// parameter, so the `github_cloud*` result is still on the address when the
// tab mounts the one connection controller that consumes it. With Cloud Git
// off the hook is inert: the address is left exactly as it came.
// ---------------------------------------------------------------------------

import { useSearchParams } from 'next/navigation';
import { useEffect } from 'react';
import { consumeRepositorySettingsParam } from './repository-settings-param';

export interface UseRepositorySettingsEntryOptions {
  /** Cloud Git's account key; `undefined` while Cloud Git is off. */
  readonly cloudGitUserKey: string | undefined;
  /** Opens the project's settings on its Repository tab. */
  readonly openRepositorySettings: (workspaceId: string) => void;
}

export function useRepositorySettingsEntry({
  cloudGitUserKey,
  openRepositorySettings,
}: UseRepositorySettingsEntryOptions): void {
  // `searchParams` re-runs this for a client-side navigation to such an
  // address, like the Add project handoff.
  const searchParams = useSearchParams();
  useEffect(() => {
    if (cloudGitUserKey === undefined) return;
    const consumed = consumeRepositorySettingsParam(window.location.href);
    if (consumed === null) return;
    window.history.replaceState(window.history.state, '', consumed.cleanedUrl);
    if (consumed.workspaceId !== null) {
      openRepositorySettings(consumed.workspaceId);
    }
  }, [cloudGitUserKey, openRepositorySettings, searchParams]);
}
