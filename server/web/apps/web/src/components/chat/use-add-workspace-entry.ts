'use client';

// ---------------------------------------------------------------------------
// How the Add project dialog is opened (REG-3021), and what Cloud Git
// hands it.
//
// The dialog opens two ways: the sidebar's single "+", and, with Cloud Git
// on, a `?addProject=<source>` address (the page a GitHub OAuth round-trip
// lands on, or a link). One state holds both, tagged with the account it was
// opened for, so another account never inherits an open dialog: unmounting the
// dialog is what aborts the in-flight work of the connection controller it
// hosts and resets its state.
//
// With Cloud Git off this hook is inert for the URL: `addProject` is not
// read, the address is left exactly as it came, nothing opens from it and the
// dialog is handed no `cloudGit`.
// ---------------------------------------------------------------------------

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
  /** The account the dialog was opened for. */
  readonly accountKey: string | undefined;
  readonly initialSource: AddProjectSource;
  /** Set only when the Cloud Git gate was on for that account. */
  readonly returnTo: string | null;
}

export interface UseAddWorkspaceEntryOptions {
  /** The authenticated user's stable key (never a session generation). */
  readonly accountKey: string | undefined;
  readonly cloudAgentsEnabled: boolean;
  /** The server-resolved Cloud Git gate. */
  readonly cloudGitEnabled: boolean;
}

export interface AddWorkspaceEntryController {
  readonly sidebarAnchor: HTMLButtonElement | undefined;
  readonly open: boolean;
  /** What to hand the dialog; `undefined` unless Cloud Git is on. */
  readonly cloudGit: AddProjectCloudGit | undefined;
  readonly openAddProject: (
    initialSource: AddProjectSource,
    sidebarAnchor?: HTMLButtonElement,
  ) => void;
  /** Closes the dialog. Drops an unsubmitted draft, never a pending claim. */
  readonly close: () => void;
}

export function useAddWorkspaceEntry({
  accountKey: rawAccountKey,
  cloudAgentsEnabled,
  cloudGitEnabled,
}: UseAddWorkspaceEntryOptions): AddWorkspaceEntryController {
  const searchParams = useSearchParams();
  const accountKey = rawAccountKey === '' ? undefined : rawAccountKey;
  // Exists only while Cloud Git is on for this signed-in cloud user. It is
  // the one stable key the dialog, its connection controller and the create
  // draft are scoped to.
  const cloudGitUserKey = resolveCloudGitUserKey({
    accountKey,
    cloudAgentsEnabled,
    cloudGitEnabled,
  });
  const [entry, setEntry] = useState<AddWorkspaceEntry | null>(null);
  if (entry !== null && entry.accountKey !== accountKey) {
    // A different account: drop the other account's entry in the render that
    // sees the change, so it can never come back if its key returns.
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

  // `?addProject=<source>` opens the dialog on that source. A handoff like the
  // other parameters the chat page scrubs, so it is removed once consumed, and
  // only it: the `github_cloud*` result stays on the address for the GitHub
  // connection controller, which the dialog mounts after this ran and which
  // alone consumes it. `searchParams` re-runs this for a client-side
  // navigation to such an address.
  useEffect(() => {
    if (cloudGitUserKey === undefined) return;
    const consumed = consumeAddProjectParam(window.location.href);
    if (consumed === null) return;
    window.history.replaceState(window.history.state, '', consumed.cleanedUrl);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the address bar is the external input here: a one-shot handoff opens the dialog
    if (consumed.source !== null) openAddProject(consumed.source);
  }, [cloudGitUserKey, openAddProject, searchParams]);

  // Another account's create draft never outlives the switch to this one. Not
  // gated on Cloud Git: it only removes data.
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
