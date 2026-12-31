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
  readonly send: (
    request: HeaderRequest,
    options?: { readonly confirmUnresolvedComments?: boolean },
  ) => void;
  readonly status: RemoteControlPrStatus | undefined;
  readonly mergeRepo: RemoteControlPrActionRowEntity['repo'];
}

function useCloudPullRequestHeader({
  row,
  prStatus,
  workspaceLocalId,
  worktreeLocalId,
}: CloudPullRequestHeaderProps): CloudPullRequestHeader | null {
  const client = useCanopyClient();
  const agentHelpers =
    useWorkspaceCapabilities(worktreeLocalId).worktreePrAgentHelpers === true;
  const { repo, repos } = row;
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

export function CloudPullRequestStatusActions(
  props: CloudPullRequestHeaderProps & {
    readonly section?: 'actions' | 'pull-request';
  },
): JSX.Element | null {
  const header = useCloudPullRequestHeader(props);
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

export function CloudPullRequestCreateAction(
  props: CloudPullRequestHeaderProps,
): JSX.Element | null {
  const header = useCloudPullRequestHeader(props);
  return header === null ? null : (
    <PullRequestCreateAction {...header.actions} />
  );
}

function useConfirmation(subject: string): {
  readonly isOpen: boolean;
  readonly open: () => void;
  readonly close: () => void;
} {
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [shown, setShown] = useState(subject);
  if (shown !== subject) {
    setShown(subject);
    setOpenFor(null);
  }
  const open = useCallback((): void => setOpenFor(subject), [subject]);
  const close = useCallback((): void => setOpenFor(null), []);
  return { isOpen: openFor === subject, open, close };
}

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

export function CloudPullRequestBaseBranchDrift(
  props: CloudPullRequestHeaderProps,
): JSX.Element | null {
  const header = useCloudPullRequestHeader(props);
  const drift = header === null ? null : driftOf(props.row, header.status);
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

const WEB_DISPLAY_POLICY = {};

export function CloudPullRequestActionError({
  row,
  worktreeLocalId,
}: {
  readonly row: RemoteControlPrActionRowEntity;
  readonly worktreeLocalId: string;
}): JSX.Element | null {
  const failureKey = `${worktreeLocalId}#${row.errorSeq}`;
  const [dismissed, setDismissed] = useState<Readonly<Record<string, number>>>(
    {},
  );
  const { errorSeq } = row;
  const onDismiss = useCallback(
    (): void =>
      setDismissed((current) => ({ ...current, [worktreeLocalId]: errorSeq })),
    [worktreeLocalId, errorSeq],
  );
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
