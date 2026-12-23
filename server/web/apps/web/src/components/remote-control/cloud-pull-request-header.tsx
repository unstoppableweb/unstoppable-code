'use client';

import {
  useCallback,
  useMemo,
  useState,
  type JSX,
  type ReactElement,
} from 'react';
import type { RemoteControlPrStatus } from '@canopy/protocol/remote-control/shell';
import { useCanopyClient, useWorkspaceCapabilities } from '@canopy/app-state';
import type { HoverCardTriggerProps } from '@canopy/ui-shared/components';
import {
  AlignBaseBranchConfirmation,
  BaseBranchDriftWarning,
  PrMergeWarningDialog,
  PullRequestActionError,
  PullRequestActions,
  PullRequestCreateAction,
  PullRequestProgressTooltip,
  planPullRequestActions,
  remoteControlPullRequestActionPayload,
  remoteControlPullRequestActionsFacts,
  remoteControlPullRequestActivity,
  remoteControlPullRequestMergeRepo,
  remoteControlPullRequestProgress,
  type BaseBranchDrift,
  type RemoteControlPullRequestActionsRow,
  type PullRequestActionRequest,
  type PullRequestActionsProps,
  type PullRequestProgressTarget,
} from '@canopy/ui-app/pull-requests';
import type {
  RemoteControlPrActionRowEntity,
  RemoteControlPrStatusEntity,
} from './remote-control-types';

/**
 * The web worktree header's PR actions for a cloud repository worktree
 * (REG-3025): the shared `PullRequestActions` desktop renders in its
 * `PrStatusBar`, fed from the server-decided action state and PR status in
 * shell state. What the user asks for goes out as `pr.action` through the
 * `CanopyClient`; a failure shows under the worktree's top bar, as desktop's
 * does (`CloudPullRequestActionError`). A
 * multi-repo worktree (REG-3023) plans and acts on every repository, as
 * desktop's header does.
 */
export interface CloudPullRequestHeaderProps {
  readonly row: RemoteControlPrActionRowEntity;
  readonly prStatus: RemoteControlPrStatusEntity | undefined;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
}

type HeaderRequest =
  | PullRequestActionRequest
  | { readonly kind: 'cancel' }
  | { readonly kind: 'align-base' };

interface CloudPullRequestHeader {
  readonly actions: PullRequestActionsProps;
  /** Sends any header request as `pr.action`. */
  readonly send: (
    request: HeaderRequest,
    options?: { readonly confirmUnresolvedComments?: boolean },
  ) => void;
  readonly status: RemoteControlPrStatus | undefined;
  /** The repository whose PR Merge acts on (one PR per click). */
  readonly mergeRepo: RemoteControlPrActionRowEntity['repo'];
}

function useCloudPullRequestHeader({
  row,
  prStatus,
  workspaceLocalId,
  worktreeLocalId,
}: CloudPullRequestHeaderProps): CloudPullRequestHeader | null {
  const client = useCanopyClient();
  // Fix, Resolve conflicts and Triage are gated per target: a host without
  // agent helpers shows them unavailable, with the reason.
  const agentHelpers =
    useWorkspaceCapabilities(worktreeLocalId).worktreePrAgentHelpers === true;
  const { repo, repos } = row;
  // The shell keys the entity by worktree; the Portal status names it.
  const status = useMemo(
    () =>
      prStatus === undefined ? undefined : { ...prStatus, worktreeLocalId },
    [prStatus, worktreeLocalId],
  );
  const remoteControlRow = useMemo(
    (): RemoteControlPullRequestActionsRow => ({
      repo,
      pendingPayload: row.pendingPayload,
      plannedSteps: row.plannedSteps,
      pendingStep: row.pendingStep,
      cancellationRequested: row.cancellationRequested,
    }),
    [
      repo,
      row.pendingPayload,
      row.plannedSteps,
      row.pendingStep,
      row.cancellationRequested,
    ],
  );
  const facts = useMemo(
    () =>
      repo === null
        ? null
        : remoteControlPullRequestActionsFacts(repo, status, {
            agentHelpers,
            ...(repos === undefined ? {} : { repos }),
          }),
    [agentHelpers, repo, repos, status],
  );
  const activity = useMemo(
    () => remoteControlPullRequestActivity(remoteControlRow),
    [remoteControlRow],
  );
  const plan = useMemo(
    () => (facts === null ? null : planPullRequestActions(facts, activity)),
    [facts, activity],
  );
  const mergeRepo = useMemo(
    () =>
      repo === null
        ? null
        : remoteControlPullRequestMergeRepo(
            repo,
            status,
            repos === undefined ? {} : { repos },
          ),
    [repo, repos, status],
  );
  const send = useCallback(
    (
      request: HeaderRequest,
      options: { readonly confirmUnresolvedComments?: boolean } = {},
    ): void => {
      if (repo === null) return;
      const built = remoteControlPullRequestActionPayload(
        request,
        repo,
        status,
        { workspaceLocalId, worktreeLocalId },
        repos === undefined ? {} : { repos },
      );
      if (built === null) return;
      const payload =
        built.action === 'merge' && options.confirmUnresolvedComments === true
          ? { ...built, confirmUnresolvedComments: true }
          : built;
      // A refusal reaches the user as the row's error, under the top bar.
      void client
        .command('pr.action', payload)
        .catch((): undefined => undefined);
    },
    [client, repo, repos, status, workspaceLocalId, worktreeLocalId],
  );
  const onAction = useCallback(
    (request: PullRequestActionRequest): void => send(request),
    [send],
  );
  const onCancel = useCallback((): void => send({ kind: 'cancel' }), [send]);
  const renderProgress = useCallback(
    (
      target: PullRequestProgressTarget,
      trigger: ReactElement<HoverCardTriggerProps>,
      options: { readonly dataTestId?: string; readonly suppressed?: boolean },
    ): ReactElement => (
      <PullRequestProgressTooltip
        model={remoteControlPullRequestProgress(target, remoteControlRow)}
        {...(options.dataTestId === undefined
          ? {}
          : { dataTestId: options.dataTestId })}
        {...(options.suppressed === undefined
          ? {}
          : { suppressed: options.suppressed })}
      >
        {trigger}
      </PullRequestProgressTooltip>
    ),
    [remoteControlRow],
  );
  return plan === null
    ? null
    : {
        actions: { plan, activity, onAction, onCancel, renderProgress },
        send,
        status,
        mergeRepo,
      };
}

/** The status run: PR and CI badges, then the git and PR actions. */
export function CloudPullRequestStatusActions(
  props: CloudPullRequestHeaderProps & {
    readonly section?: 'actions' | 'pull-request';
  },
): JSX.Element | null {
  const header = useCloudPullRequestHeader(props);
  // Merge on a PR with unresolved (or unknown) review threads asks first, as
  // desktop does. This host has no triage chat, so the dialog shows that
  // choice unavailable. The question is about one PR at one head into one
  // base: it closes when the worktree, the PR, its head or its base changes,
  // so confirming never merges anything the user was not asked about. In a
  // multi-repo worktree it is the one PR Merge acts on.
  const mergeRepo = header?.mergeRepo ?? null;
  const pr =
    header?.status?.repos?.find((entry) => entry.repoId === mergeRepo?.repoId)
      ?.status ??
    header?.status?.repos?.[0]?.status ??
    null;
  const mergeSubject = `${props.worktreeLocalId}/${mergeRepo?.repoId ?? ''}#${pr?.number ?? ''}@${
    mergeRepo?.prHeadSha ?? ''
  }->${pr?.baseRefName ?? ''}`;
  const confirmingMerge = useConfirmation(mergeSubject);
  if (header === null) return null;
  const { actions, send } = header;
  return (
    <>
      <PullRequestActions
        {...actions}
        section={props.section}
        onAction={(request): void => {
          if (
            request.kind === 'merge' &&
            actions.plan.merge?.warning === true
          ) {
            confirmingMerge.open();
            return;
          }
          actions.onAction(request);
        }}
      />
      {confirmingMerge.isOpen && typeof pr?.url === 'string' && (
        <PrMergeWarningDialog
          {...(pr.unresolvedReviewThreadCount === undefined
            ? {}
            : { unresolvedReviewThreadCount: pr.unresolvedReviewThreadCount })}
          prUrl={pr.url}
          isSubmitting={actions.activity.mergingPr}
          onConfirm={(): void => {
            confirmingMerge.close();
            send({ kind: 'merge' }, { confirmUnresolvedComments: true });
          }}
          onClose={confirmingMerge.close}
        />
      )}
    </>
  );
}

/** Create PR, in the header's solid cluster. */
export function CloudPullRequestCreateAction(
  props: CloudPullRequestHeaderProps,
): JSX.Element | null {
  const header = useCloudPullRequestHeader(props);
  return header === null ? null : (
    <PullRequestCreateAction {...header.actions} />
  );
}

/**
 * A confirmation open for one subject only: it reads as closed, and closes,
 * once the subject it was opened for is no longer the one shown.
 */
function useConfirmation(subject: string): {
  readonly isOpen: boolean;
  readonly open: () => void;
  readonly close: () => void;
} {
  const [openFor, setOpenFor] = useState<string | null>(null);
  // Reset while rendering the new subject (React's pattern for state that
  // follows a prop), so a later return to the old one stays closed.
  const [shown, setShown] = useState(subject);
  if (shown !== subject) {
    setShown(subject);
    setOpenFor(null);
  }
  const open = useCallback((): void => setOpenFor(subject), [subject]);
  const close = useCallback((): void => setOpenFor(null), []);
  return { isOpen: openFor === subject, open, close };
}

/** The drift between the worktree's tracked base and its PR's base. */
function driftOf(
  row: RemoteControlPrActionRowEntity,
  status: RemoteControlPrStatus | undefined,
): BaseBranchDrift | null {
  const { repo } = row;
  const pr = status?.repos?.[0]?.status ?? null;
  if (repo === null || pr === null) return null;
  const open = pr.state === 'open' || pr.state === 'draft';
  if (
    !open ||
    typeof pr.number !== 'number' ||
    pr.baseRefName === undefined ||
    repo.baseBranch === undefined ||
    pr.baseRefName === repo.baseBranch
  ) {
    return null;
  }
  return {
    repoId: repo.repoId,
    repoName: repo.repoName,
    localBaseBranch: repo.baseBranch,
    prBaseBranch: pr.baseRefName,
    prNumber: pr.number,
  };
}

/**
 * The base-branch drift warning beside the base branch: the PR targets a
 * different base than the worktree tracks. Clicking asks to align the
 * worktree with the PR (desktop's "Align base branch with PR?"); the PR is
 * never retargeted.
 */
export function CloudPullRequestBaseBranchDrift(
  props: CloudPullRequestHeaderProps,
): JSX.Element | null {
  const header = useCloudPullRequestHeader(props);
  const drift = header === null ? null : driftOf(props.row, header.status);
  // Bound to the drift it asks about, as the merge question is.
  const confirming = useConfirmation(
    `${props.worktreeLocalId}#${drift?.prNumber ?? ''}:${drift?.prBaseBranch ?? ''}`,
  );
  if (header === null || drift === null) return null;
  const pending = props.row.pendingPayload?.action === 'update_base_branch';
  return confirming.isOpen || pending ? (
    <AlignBaseBranchConfirmation
      drifts={[drift]}
      pending={pending}
      onConfirm={(): void => {
        confirming.close();
        header.send({ kind: 'align-base' });
      }}
      onClose={(): void => {
        if (!pending) confirming.close();
      }}
    />
  ) : (
    <BaseBranchDriftWarning drifts={[drift]} onAlign={confirming.open} />
  );
}

// The web shows no raw detail: the empty policy fails closed.
const WEB_DISPLAY_POLICY = {};

/**
 * The row's failed git or PR action, under the worktree's top bar: the shared
 * banner desktop shows under its own. Dismissal is per worktree and failure
 * (`errorSeq`), so the same message failing again shows again, and one
 * worktree's dismissal never hides another's.
 */
export function CloudPullRequestActionError({
  row,
  worktreeLocalId,
}: {
  readonly row: RemoteControlPrActionRowEntity;
  readonly worktreeLocalId: string;
}): JSX.Element | null {
  const failureKey = `${worktreeLocalId}#${row.errorSeq}`;
  // The dismissed `errorSeq` per worktree, so dismissing one worktree's
  // failure keeps another's dismissed one hidden after switching back.
  const [dismissed, setDismissed] = useState<Readonly<Record<string, number>>>(
    {},
  );
  const { errorSeq } = row;
  const onDismiss = useCallback(
    (): void =>
      setDismissed((current) => ({ ...current, [worktreeLocalId]: errorSeq })),
    [worktreeLocalId, errorSeq],
  );
  // A new attempt clears the row's error before it runs.
  if (row.error === null) return null;
  if (dismissed[worktreeLocalId] === errorSeq) return null;
  return (
    <PullRequestActionError
      key={failureKey}
      error={row.error}
      onDismiss={onDismiss}
      displayPolicy={WEB_DISPLAY_POLICY}
    />
  );
}
