'use client';

import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  addProjectReturnTo,
  cloudGitUserKey as resolveCloudGitUserKey,
  consumeAddProjectParam,
  type AddProjectCloudGit,
  type AddProjectSource,
} from './add-project-param';
import {
  discardUnclaimedRepositoryCreateDraft,
  purgeRepositoryCreateDraftsExcept,
} from './cloud-repository-create-draft';

interface AddWorkspaceEntry {
  readonly sidebarAnchor: HTMLButtonElement | undefined;
  readonly accountKey: string | undefined;
  readonly initialSource: AddProjectSource;
  readonly returnTo: string | null;
}

export interface UseAddWorkspaceEntryOptions {
  readonly accountKey: string | undefined;
  readonly cloudAgentsEnabled: boolean;
  readonly cloudGitEnabled: boolean;
}

export interface AddWorkspaceEntryController {
  readonly sidebarAnchor: HTMLButtonElement | undefined;
  readonly open: boolean;
  readonly cloudGit: AddProjectCloudGit | undefined;
  readonly openAddProject: (
    initialSource: AddProjectSource,
    sidebarAnchor?: HTMLButtonElement,
  ) => void;
  readonly close: () => void;
}

export function useAddWorkspaceEntry({
  accountKey: rawAccountKey,
  cloudAgentsEnabled,
  cloudGitEnabled,
}: UseAddWorkspaceEntryOptions): AddWorkspaceEntryController {
  const searchParams = useSearchParams();
  const accountKey = rawAccountKey === '' ? undefined : rawAccountKey;
  const cloudGitUserKey = resolveCloudGitUserKey({
    accountKey,
    cloudAgentsEnabled,
    cloudGitEnabled,
  });
  const [entry, setEntry] = useState<AddWorkspaceEntry | null>(null);
  if (entry !== null && entry.accountKey !== accountKey) {
    setEntry(null);
  }
  const open = entry !== null && entry.accountKey === accountKey;

  const openAddProject = useCallback(
    (
      initialSource: AddProjectSource,
      sidebarAnchor?: HTMLButtonElement,
    ): void => {
      setEntry({
        sidebarAnchor,
        accountKey,
        initialSource,
        returnTo:
          cloudGitUserKey === undefined
            ? null
            : addProjectReturnTo(initialSource, window.location),
      });
    },
    [accountKey, cloudGitUserKey],
  );

  const close = useCallback((): void => {
    setEntry(null);
    if (cloudGitUserKey !== undefined) {
      discardUnclaimedRepositoryCreateDraft(cloudGitUserKey);
    }
  }, [cloudGitUserKey]);

  const cloudGit = useMemo((): AddProjectCloudGit | undefined => {
    if (!open || entry === null || cloudGitUserKey === undefined) {
      return undefined;
    }
    const { initialSource, returnTo } = entry;
    return returnTo === null
      ? undefined
      : { userId: cloudGitUserKey, initialSource, returnTo };
  }, [open, entry, cloudGitUserKey]);

  useEffect(() => {
    if (cloudGitUserKey === undefined) return;
    const consumed = consumeAddProjectParam(window.location.href);
    if (consumed === null) return;
    window.history.replaceState(window.history.state, '', consumed.cleanedUrl);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the address bar is the external input here: a one-shot handoff opens the dialog
    if (consumed.source !== null) openAddProject(consumed.source);
  }, [cloudGitUserKey, openAddProject, searchParams]);

  useEffect(() => {
    if (accountKey !== undefined) purgeRepositoryCreateDraftsExcept(accountKey);
  }, [accountKey]);

  return {
    open,
    sidebarAnchor: entry?.sidebarAnchor,
    cloudGit,
    openAddProject,
    close,
  };
}
