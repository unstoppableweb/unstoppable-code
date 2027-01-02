'use client';

import { forwardRef, type JSX, type ReactElement, type ReactNode } from 'react';
import {
  ActivityActionRow,
  useInActivityCard,
  type HeaderActionButtonProps,
  CancelActionButton,
  HeaderActionButton,
  PullRequestHeaderStatus,
  HoverCard,
  RunningActionIcon,
  ThinkingSpinner,
  Tooltip,
  type HoverCardTriggerProps,
} from '@canopy/ui-shared/components';
import {
  ChatIcon,
  GitCommitIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  SplitPrIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import type { BranchSyncAction } from './branch-actions';
import {
  CreatePrLabel,
  getBranchSyncActionLabel,
  getCreatePrActionName,
} from './pull-request-actions-copy';
import type {
  PullRequestActionsActivity,
  PullRequestActionsPlan,
  PullRequestCreatePlan,
} from './pull-request-actions-plan';
import {
  CiStatusBadgeWithPopover,
  MultiRepoPrControl,
  PullRequestStateBadgeWithTooltip,
} from './PullRequestBadges';

export type PullRequestActionRequest =
  | { readonly kind: 'branch-sync'; readonly action: BranchSyncAction }
  | {
      readonly kind: 'create-pr';
      readonly repoIds: readonly string[] | undefined;
    }
  | {
      readonly kind: 'local-commit';
      readonly repoIds: readonly string[] | undefined;
    }
  | { readonly kind: 'local-merge' }
  | { readonly kind: 'merge' }
  | { readonly kind: 'resolve-conflicts' }
  | { readonly kind: 'fix-ci' }
  | { readonly kind: 'split-pr' }
  | { readonly kind: 'open-pr-details' };

export type PullRequestProgressTarget =
  | { readonly type: 'commit-push'; readonly action: BranchSyncAction }
  | { readonly type: 'merge' }
  | { readonly type: 'merge-pr' }
  | { readonly type: 'create-pr' };

export type PullRequestProgressRenderer = (
  target: PullRequestProgressTarget,
  trigger: ReactElement<HoverCardTriggerProps>,
  options: { readonly dataTestId?: string; readonly suppressed?: boolean },
) => ReactElement;

const renderWithoutProgress: PullRequestProgressRenderer = (_target, trigger) =>
  trigger;

export const HEADER_PRIORITY = {
  archive:
    'canopy-shed flex min-w-0 invisible w-0 -ms-2 overflow-clip opacity-0 @[560px]/topbar:overflow-visible @[560px]/topbar:visible @[560px]/topbar:w-auto @[560px]/topbar:ms-0 @[560px]/topbar:opacity-100',
  createPr:
    'canopy-shed flex min-w-0 invisible w-0 -ms-2 overflow-clip opacity-0 @[480px]/topbar:overflow-visible @[480px]/topbar:visible @[480px]/topbar:w-auto @[480px]/topbar:ms-0 @[480px]/topbar:opacity-100',
  createPrSlot: '@max-[480px]/topbar:has-[>*>.canopy-shed:only-child]:hidden',
  badges: 'hidden @[420px]/topbar:flex',
  badgesSlot: '@max-[420px]/topbar:has-[>.hidden:only-child]:hidden',
  openIn:
    'canopy-shed flex min-w-0 invisible w-0 -ms-2 overflow-clip opacity-0 @[360px]/topbar:overflow-visible @[360px]/topbar:visible @[360px]/topbar:w-auto @[360px]/topbar:ms-0 @[360px]/topbar:opacity-100',
  pinLabels: 'hidden @[760px]/topbar:flex',
  pinCompact: 'flex @[760px]/topbar:hidden',
  pins: 'hidden @[400px]/topbar:flex',
} as const;

export interface PullRequestActionsProps {
  readonly plan: PullRequestActionsPlan;
  readonly activity: PullRequestActionsActivity;
  readonly onAction: (request: PullRequestActionRequest) => void;
  readonly onCancel: () => void;
  readonly renderProgress?: PullRequestProgressRenderer;
  readonly renderMergeQueueStatus?: () => ReactNode;
}

const GitActionButton = forwardRef<
  HTMLButtonElement,
  Omit<HeaderActionButtonProps, 'iconOnly'> & {
    readonly icon: ReactNode;
    readonly cardLabel?: string;
    readonly 'data-testid'?: string;
  }
>(function GitActionButton(
  { icon, cardLabel, children, groupHover, ...props },
  ref,
): JSX.Element {
  if (!useInActivityCard()) {
    return (
      <HeaderActionButton {...props} groupHover={groupHover} ref={ref}>
        {icon}
        {children}
      </HeaderActionButton>
    );
  }
  const {
    tone,
    tooltipLabel,
    onClick,
    disabled,
    'data-testid': testId,
    'aria-label': ariaLabel,
    ...buttonProps
  } = props;
  const row = (
    <ActivityActionRow
      icon={
        tone === 'warning' ? (
          <span className="inline-flex fg-warning">{icon}</span>
        ) : (
          icon
        )
      }
      buttonProps={{ ...buttonProps, ref }}
      onClick={onClick}
      disabled={disabled}
      testId={testId}
      ariaLabel={ariaLabel}
      label={cardLabel ?? children}
    />
  );
  return tooltipLabel ? (
    <Tooltip className="w-full" label={tooltipLabel}>
      {row}
    </Tooltip>
  ) : (
    row
  );
});

function useGitActionGroup(): string {
  return useInActivityCard()
    ? 'group/gitaction relative flex w-full items-center'
    : 'group/gitaction relative inline-flex items-center';
}

function isBusy(activity: PullRequestActionsActivity): boolean {
  return (
    activity.committingAndPushing ||
    activity.mergingLocalBranches ||
    activity.mergingPr
  );
}

function BranchSyncButton({
  action,
  activity,
  onAction,
  onCancel,
  renderProgress,
}: {
  readonly action: BranchSyncAction;
  readonly activity: PullRequestActionsActivity;
  readonly onAction: PullRequestActionsProps['onAction'];
  readonly onCancel: () => void;
  readonly renderProgress: PullRequestProgressRenderer;
}): JSX.Element {
  const groupClass = useGitActionGroup();
  const isReviewing = activity.commitReviewPending;
  const isActive =
    activity.committingAndPushing && activity.activeBranchSyncAction === action;
  const isRefreshing = activity.refreshing && isActive;
  const requiresReview =
    action === 'commit-and-push' || action === 'pull-commit-and-push';
  const label =
    isReviewing && requiresReview
      ? 'Review…'
      : getBranchSyncActionLabel(action);
  const cancellable =
    isActive && !isRefreshing && !activity.cancellationRequested;

  return (
    <div className={groupClass}>
      {renderProgress(
        { type: 'commit-push', action },
        <GitActionButton
          tone="accent"
          groupHover
          onClick={() => {
            if (cancellable) {
              onCancel();
              return;
            }
            onAction({ kind: 'branch-sync', action });
          }}
          disabled={cancellable ? false : isBusy(activity) || isReviewing}
          aria-label={
            cancellable
              ? `Cancel ${label.charAt(0).toLowerCase()}${label.slice(1)}`
              : undefined
          }
          data-testid="pr-status-bar-branch-sync"
          icon={
            isActive && !isReviewing ? (
              <RunningActionIcon
                cancellationRequested={activity.cancellationRequested}
                spinnerTone="accent"
              />
            ) : (
              <GitCommitIcon size="sm" />
            )
          }
        >
          {label}
        </GitActionButton>,
        {},
      )}
      {cancellable && (
        <CancelActionButton
          onCancel={onCancel}
          label={`Cancel ${label.charAt(0).toLowerCase()}${label.slice(1)}`}
        />
      )}
    </div>
  );
}

function createPrCancellable(activity: PullRequestActionsActivity): boolean {
  return (
    activity.creatingPr &&
    activity.createCancellable !== false &&
    !activity.refreshing &&
    !activity.cancellationRequested
  );
}

function CreatePrButton({
  create,
  activity,
  onAction,
  onCancel,
  renderProgress,
  testId,
}: {
  readonly create: PullRequestCreatePlan;
  readonly activity: PullRequestActionsActivity;
  readonly onAction: PullRequestActionsProps['onAction'];
  readonly onCancel: () => void;
  readonly renderProgress: PullRequestProgressRenderer;
  readonly testId?: string;
}): ReactElement {
  const cancellable = createPrCancellable(activity);
  return renderProgress(
    { type: 'create-pr' },
    <GitActionButton
      cardLabel={getCreatePrActionName(create.label)}
      onClick={() => {
        if (cancellable) {
          onCancel();
          return;
        }
        onAction({ kind: 'create-pr', repoIds: create.repoIds });
      }}
      disabled={cancellable ? false : activity.creatingPr || isBusy(activity)}
      {...(testId === undefined ? {} : { 'data-testid': testId })}
      aria-label={
        cancellable ? 'Cancel create PR' : getCreatePrActionName(create.label)
      }
      groupHover
      icon={
        activity.creatingPr ? (
          <RunningActionIcon
            cancellationRequested={activity.cancellationRequested}
            spinnerTone="accent"
          />
        ) : (
          <GitPullRequestIcon size="sm" className="shrink-0" />
        )
      }
    >
      <CreatePrLabel {...create.label} />
    </GitActionButton>,
    {},
  );
}

export function PullRequestActions({
  plan,
  activity,
  onAction,
  onCancel,
  renderProgress = renderWithoutProgress,
  renderMergeQueueStatus,
  section,
}: PullRequestActionsProps & {
  readonly section?: 'actions' | 'pull-request';
}): JSX.Element {
  const groupClass = useGitActionGroup();
  const showGit = section !== 'pull-request';
  const showPR = section !== 'actions';
  const busy = isBusy(activity);
  const { badges } = plan;

  const fixBlocked = plan.fixCi?.blockedReason;
  const ciFixButton =
    plan.fixCi === null ? null : (
      <GitActionButton
        tone="warning"
        cardLabel="Fix failing CI checks"
        tooltipLabel={fixBlocked ?? 'Fix failing CI checks'}
        onClick={
          fixBlocked === undefined
            ? (): void => onAction({ kind: 'fix-ci' })
            : undefined
        }
        disabled={fixBlocked === undefined ? activity.startingCiFix : false}
        aria-disabled={fixBlocked === undefined ? undefined : true}
        data-testid="pr-status-bar-fix-ci"
        aria-label="Fix failing CI checks"
        icon={
          activity.startingCiFix ? (
            <div className="pr-1 empty:hidden">
              <ThinkingSpinner tone="emphasis" quiet />
            </div>
          ) : (
            <ChatIcon size="sm" />
          )
        }
      >
        Fix
      </GitActionButton>
    );

  const localCommitRunning =
    activity.committingAndPushing &&
    activity.activeBranchSyncAction === 'commit';
  const localCommitCancellable =
    localCommitRunning &&
    !activity.refreshing &&
    !activity.cancellationRequested;
  const localMergeCancellable =
    activity.mergingLocalBranches &&
    !activity.refreshing &&
    !activity.cancellationRequested;
  const mergePrCancellable =
    activity.mergeCancellable !== false &&
    (activity.mergingPr || activity.mergeChecking) &&
    !activity.refreshing &&
    !activity.mergeRefreshing &&
    !activity.cancellationRequested;
  const mergeChatStarting =
    activity.mergingPr && plan.merge?.onlyStartsChat === true;
  const mergePrCancelOffered = mergePrCancellable && !mergeChatStarting;

  return (
    <>
      {section === 'pull-request' && badges !== null && (
        <>
          {badges.pr === null && (
            <ActivityActionRow
              icon={<GitPullRequestIcon />}
              label="Pull request details"
              onClick={() => onAction({ kind: 'open-pr-details' })}
            />
          )}
          {badges.checkStatus !== 'none' && (
            <CiStatusBadgeWithPopover
              activityRow
              status={badges.checkStatus}
              checkDetails={badges.checkDetails}
            />
          )}
          {ciFixButton}
        </>
      )}
      {section === undefined && badges !== null && badges.pr === null && (
        <>
          <MultiRepoPrControl
            openRepos={badges.openRepos}
            onOpen={() => onAction({ kind: 'open-pr-details' })}
          />
          <CiStatusBadgeWithPopover
            status={badges.checkStatus}
            checkDetails={badges.checkDetails}
          />
          {ciFixButton}
        </>
      )}
      {section === undefined && badges !== null && badges.pr !== null && (
        <div className={`${HEADER_PRIORITY.badges} items-center gap-1`}>
          <CiStatusBadgeWithPopover
            status={badges.checkStatus}
            checkDetails={badges.checkDetails}
          />
          <PullRequestStateBadgeWithTooltip pr={badges.pr} />
          {ciFixButton}
        </div>
      )}

      {showGit &&
        plan.branchSync.map((action) => (
          <BranchSyncButton
            key={action}
            action={action}
            activity={activity}
            onAction={onAction}
            onCancel={onCancel}
            renderProgress={renderProgress}
          />
        ))}

      {showPR &&
        plan.splitPr !== null &&
        (plan.splitPr.blockedReason === undefined ? (
          <GitActionButton
            tone="neutral"
            onClick={() => onAction({ kind: 'split-pr' })}
            data-testid="split-pr-status-bar-button"
            icon={<SplitPrIcon size="sm" />}
          >
            Split PR
          </GitActionButton>
        ) : (
          <GitActionButton
            tone="neutral"
            tooltipLabel={plan.splitPr.blockedReason}
            aria-disabled="true"
            data-testid="split-pr-status-bar-button"
            icon={<SplitPrIcon size="sm" />}
          >
            Split PR
          </GitActionButton>
        ))}

      {showGit && plan.localCommit !== null && (
        <span className={groupClass}>
          {renderProgress(
            { type: 'commit-push', action: 'commit' },
            <GitActionButton
              tone="accent"
              groupHover
              onClick={
                localCommitCancellable
                  ? onCancel
                  : (): void =>
                      onAction({
                        kind: 'local-commit',
                        repoIds: plan.localCommit?.repoIds,
                      })
              }
              disabled={
                localCommitCancellable
                  ? false
                  : busy || activity.commitReviewPending
              }
              aria-label={localCommitCancellable ? 'Cancel commit' : undefined}
              data-testid="pr-status-bar-local-commit"
              icon={
                localCommitRunning ? (
                  <RunningActionIcon
                    cancellationRequested={activity.cancellationRequested}
                    spinnerTone="accent"
                  />
                ) : (
                  <GitCommitIcon size="sm" />
                )
              }
            >
              {activity.commitReviewPending ? 'Review…' : 'Commit'}
            </GitActionButton>,
            {},
          )}
          {localCommitCancellable && (
            <CancelActionButton onCancel={onCancel} label="Cancel commit" />
          )}
        </span>
      )}
      {showGit && plan.localMerge && (
        <span className={groupClass}>
          {renderProgress(
            { type: 'merge' },
            <GitActionButton
              tone="accent"
              groupHover
              onClick={
                localMergeCancellable
                  ? onCancel
                  : (): void => onAction({ kind: 'local-merge' })
              }
              disabled={
                localMergeCancellable
                  ? false
                  : busy || activity.creatingPr || activity.commitReviewPending
              }
              aria-label={localMergeCancellable ? 'Cancel merge' : undefined}
              icon={
                activity.mergingLocalBranches ? (
                  <RunningActionIcon
                    cancellationRequested={activity.cancellationRequested}
                    spinnerTone="accent"
                  />
                ) : (
                  <GitMergeIcon size="sm" />
                )
              }
            >
              Merge
            </GitActionButton>,
            {},
          )}
          {localMergeCancellable && (
            <CancelActionButton onCancel={onCancel} label="Cancel merge" />
          )}
        </span>
      )}

      {showGit && plan.additionalCreatePr !== null && (
        <span className={groupClass}>
          <CreatePrButton
            create={plan.additionalCreatePr}
            activity={activity}
            onAction={onAction}
            onCancel={onCancel}
            renderProgress={renderProgress}
          />
          {createPrCancellable(activity) && (
            <CancelActionButton onCancel={onCancel} label="Cancel create PR" />
          )}
        </span>
      )}

      {section === 'actions' && (
        <PullRequestCreateAction
          plan={plan}
          activity={activity}
          onAction={onAction}
          onCancel={onCancel}
          renderProgress={renderProgress}
        />
      )}

      {showPR && plan.merge !== null && (
        <span className={groupClass}>
          <Tooltip
            className={section ? 'w-full' : undefined}
            suppressed={activity.mergingPr}
            label={plan.merge.help}
          >
            {renderProgress(
              { type: 'merge-pr' },
              <GitActionButton
                tone={plan.merge.warning ? 'warning' : 'accent'}
                groupHover
                onClick={
                  mergePrCancelOffered
                    ? onCancel
                    : plan.merge.blockedReason === undefined
                      ? (): void => onAction({ kind: 'merge' })
                      : undefined
                }
                disabled={
                  mergePrCancelOffered || plan.merge.blockedReason !== undefined
                    ? false
                    : activity.mergingPr ||
                      activity.creatingPr ||
                      activity.mergeChecking
                }
                aria-disabled={
                  plan.merge.blockedReason === undefined ? undefined : true
                }
                aria-label={mergePrCancelOffered ? 'Cancel merge' : undefined}
                aria-busy={mergeChatStarting || undefined}
                data-testid="pr-status-bar-merge-pr"
                data-merge-via={plan.merge.via}
                icon={
                  activity.mergingPr || activity.mergeChecking ? (
                    <RunningActionIcon
                      cancellationRequested={
                        activity.cancellationRequested || mergeChatStarting
                      }
                      spinnerTone="inherit"
                    />
                  ) : plan.merge.via === 'chat' ? (
                    <ChatIcon size="sm" />
                  ) : (
                    <GitMergeIcon size="sm" />
                  )
                }
              >
                Merge
              </GitActionButton>,
              {
                dataTestId: 'pr-status-bar-merge-pr-tooltip',
                suppressed: plan.merge.onlyStartsChat,
              },
            )}
          </Tooltip>
          {mergePrCancelOffered && (
            <CancelActionButton
              onCancel={onCancel}
              label="Cancel merge"
              tone={plan.merge.warning ? 'warning' : 'accent'}
            />
          )}
        </span>
      )}

      {showPR &&
        plan.mergeQueue !== null &&
        (renderMergeQueueStatus?.() ?? (
          <Tooltip label="GitHub merges this pull request when the merge queue's checks pass">
            <PullRequestHeaderStatus
              intent="queued"
              data-testid="pr-status-bar-merge-queue"
            >
              <GitMergeIcon size="sm" />
              {plan.mergeQueue.label}
            </PullRequestHeaderStatus>
          </Tooltip>
        ))}

      {showPR &&
        plan.resolveConflicts !== null &&
        (plan.resolveConflicts.blockedReason === undefined ? (
          <HoverCard
            triggerWrapperClassName={section ? 'w-full' : undefined}
            surfaceClassName="min-w-55 max-w-75"
            surfacePadding="card"
            content={
              <div className="flex flex-col gap-1">
                <div className="font-medium fg-primary">
                  Merge conflicts detected
                </div>
                <span className="fg-secondary">
                  Click to have an agent handle resolving the conflicts then
                  commit and push the resolved merge
                </span>
              </div>
            }
          >
            <GitActionButton
              tone="neutral"
              onClick={() => onAction({ kind: 'resolve-conflicts' })}
              disabled={activity.startingConflictResolution}
              data-testid="pr-status-bar-resolve-conflicts"
              icon={
                activity.startingConflictResolution ? (
                  <div className="pr-1 empty:hidden">
                    <ThinkingSpinner tone="primary" quiet />
                  </div>
                ) : (
                  <ChatIcon size="sm" />
                )
              }
            >
              Resolve, commit &amp; push
            </GitActionButton>
          </HoverCard>
        ) : (
          <GitActionButton
            tone="neutral"
            tooltipLabel={plan.resolveConflicts.blockedReason}
            aria-disabled="true"
            data-testid="pr-status-bar-resolve-conflicts"
            icon={<ChatIcon size="sm" />}
          >
            Resolve, commit &amp; push
          </GitActionButton>
        ))}
    </>
  );
}

export function PullRequestCreateAction({
  plan,
  activity,
  onAction,
  onCancel,
  renderProgress = renderWithoutProgress,
}: PullRequestActionsProps): JSX.Element | null {
  const groupClass = useGitActionGroup();
  const inCard = useInActivityCard();
  const create = plan.createPr;
  if (create === null) return null;
  return (
    <span className={groupClass}>
      <div className={inCard ? 'w-full' : HEADER_PRIORITY.createPr}>
        <Tooltip
          className={inCard ? 'w-full' : undefined}
          label={getCreatePrActionName(create.label)}
          suppressed={activity.creatingPr || isBusy(activity)}
        >
          <CreatePrButton
            create={create}
            activity={activity}
            onAction={onAction}
            onCancel={onCancel}
            renderProgress={renderProgress}
            testId="pr-status-bar-primary-action"
          />
        </Tooltip>
      </div>
      {createPrCancellable(activity) && (
        <CancelActionButton onCancel={onCancel} label="Cancel create PR" />
      )}
    </span>
  );
}
