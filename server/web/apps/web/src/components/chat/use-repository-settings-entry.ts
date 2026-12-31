'use client';

import { useSearchParams } from 'next/navigation';
import { useEffect } from 'react';
import { consumeRepositorySettingsParam } from './repository-settings-param';

export interface UseRepositorySettingsEntryOptions {
  readonly cloudGitUserKey: string | undefined;
  readonly openRepositorySettings: (workspaceId: string) => void;
}

export function useRepositorySettingsEntry({
  cloudGitUserKey,
  openRepositorySettings,
}: UseRepositorySettingsEntryOptions): void {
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
