import { countActivityPullRequests } from '@canopy/protocol/pull-requests';
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  ActivityCardItem,
  ActivityCardState,
  StatusGlyph,
  useInActivityCard,
  Stack,
  Button,
  EmptyStateText,
  Notice,
  NoticeButton,
  Surface,
} from '@canopy/ui-shared/components';
import {
  BranchIcon,
  GitPullRequestIcon,
  SplitPrIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { ActivitySection } from './ActivitySection';
import { LoadingSpinner } from '../shared/loading/spinners/LoadingSpinner';
import { Tooltip } from '@canopy/ui-shared/components';
import {
  isSplitPrEligible,
  useGitHubStore,
  worktreeKey,
} from '@/stores/githubStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { createDiffStatsKey } from '@/stores/projectsStore.diffStats';
import { useActivityStore } from '@/stores/activityStore';
import { useSplitPrGatingPreferences } from '@/hooks/useSplitPrPreferences';
import { useSplitPrReadiness } from '@/hooks/useSplitPrReadiness';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import {
  deriveSplitPrEligibilityInputs,
  splitPrLineCount,
  SPLIT_PR_BLOCKER_COPY,
} from '@/lib/splitPrEligibilityInputs';
import type {
  PrStatusData,
  RepoPrStatus,
  SplitPrDiscardResponse,
  SplitPrMap,
  SplitPrExecutionErrorCode,
  SplitPrPlanRefusalCode,
  SplitPrProgressEvent,
} from '@canopy/desktop-shared/types/github';
import type { SplitPlanIssue } from '@canopy/desktop-shared/types/pr-split-plan';
import {
  PullRequestSectionBody,
  type PullRequestSectionPrStatus,
  type PullRequestSectionRepo,
} from '@canopy/ui-app/pull-request-section-body';
import { PullRequestReviewApprovalNotice } from '@canopy/ui-app/review-approval-link';
import { brandText } from '@/lib/brand';
import { useProjectReviewApprovalRunOwner } from '@/lib/review-approval-run-owner';
import { isPrReadyToMerge } from '@/lib/pr-mergeability';
import {
  useActivitySectionChrome,
  type CollapsedIconColor,
} from '@/components/shared/panel-section';
import { SplitProgressChecklist } from './SplitProgressChecklist';
import { SplitFailureModal } from './SplitFailureModal';
import { SplitInterruptedModal } from './SplitInterruptedModal';
import { SplitResultSummary } from './SplitResultSummary';
import {
  buildSplitProgressView,
  type SplitProgressView,
} from '@/lib/split-progress';
import { isPairedComputerTask } from '@/lib/panels/paired-computer-support';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { PairedActivityUpdateNotice } from './PairedActivityUpdateNotice';
import { usePairedPullRequestReads } from './usePairedActivityReads';

const pairedPullRequestAsked = new Map<string, number>();
const PAIRED_PULL_REQUEST_ASK_MS = 2_000;

// eslint-disable-next-line react-refresh/only-export-components
export function usePairedPullRequestLoad(
  projectId: string,
  worktreeId: string,
): void {
  const reads = usePairedPullRequestReads(projectId);
  const requestFastRefresh = useGitHubStore(
    (state) => state.requestFastRefresh,
  );
  useEffect(() => {
    if (reads !== 'served') return;
    const key = worktreeKey(projectId, worktreeId);
    const now = Date.now();
    if (
      now - (pairedPullRequestAsked.get(key) ?? 0) <
      PAIRED_PULL_REQUEST_ASK_MS
    )
      return;
    pairedPullRequestAsked.set(key, now);
    void requestFastRefresh(projectId, worktreeId);
  }, [reads, projectId, worktreeId, requestFastRefresh]);
}

interface PullRequestSectionProps {
  projectId: string;
  worktreeId: string;
}

function toBodyStatus(
  status: PrStatusData | null,
): PullRequestSectionPrStatus | null {
  if (!status) {
    return null;
  }
  return { ...status, isMergeReady: isPrReadyToMerge(status) };
}

function toBodyRepo(repo: RepoPrStatus): PullRequestSectionRepo {
  return {
    repoId: repo.repoId,
    repoName: repo.repoName,
    status: toBodyStatus(repo.status),
  };
}

const SPLIT_PR_REFUSAL_COPY: Record<SplitPrPlanRefusalCode, string | null> = {
  head_out_of_sync:
    'Local branch is out of sync with the PR — push or pull first.',
  base_not_ancestor: 'Rebase or merge the base branch first.',
  fork_pr_unsupported: 'Splitting a PR opened from a fork is not supported.',
  no_open_pr: 'There is no open pull request to split.',
  multi_repo_unsupported:
    'Splitting is only supported in single-repo projects.',
  service_login: null,
  invalid_plan: null,
};

function getSplitRefusalCopy(refusal: {
  code: SplitPrPlanRefusalCode;
  message: string;
}): string {
  return SPLIT_PR_REFUSAL_COPY[refusal.code] ?? refusal.message;
}

function formatSplitPlanIssue(issue: SplitPlanIssue): string {
  return issue.childIndex !== undefined
    ? `Child ${issue.childIndex}: ${issue.message}`
    : issue.message;
}

const SPLIT_PR_REFUSAL_ISSUES_DISPLAY_CAP = 8;

function SplitProgressOverlay({
  view,
  isSplitting,
  canRetry,
  canEditPlan,
  onCancel,
  onRetry,
  onEditPlan,
  onDismiss,
}: {
  view: SplitProgressView;
  isSplitting: boolean;
  canRetry: boolean;
  canEditPlan: boolean;
  onCancel: () => void;
  onRetry: () => void;
  onEditPlan: () => void;
  onDismiss: () => void;
}): JSX.Element {
  return (
    <Surface
      variant="subtle"
      corner="8"
      padding="compact"
      data-testid="split-progress"
    >
      <div className="flex flex-col gap-2">
        <SplitProgressChecklist view={view} />
        <div className="flex flex-wrap gap-2">
          {isSplitting && (
            <Button
              size="compact"
              onClick={onCancel}
              data-testid="split-progress-cancel"
            >
              Cancel
            </Button>
          )}
          {view.terminal === 'error' && canRetry && (
            <Button
              size="compact"
              onClick={onRetry}
              data-testid="split-progress-retry"
            >
              Try again
            </Button>
          )}
          {view.terminal === 'error' && canEditPlan && (
            <Button
              size="compact"
              onClick={onEditPlan}
              data-testid="split-progress-edit-plan"
            >
              Edit plan
            </Button>
          )}
          {(view.terminal === 'error' || view.terminal === 'cancelled') && (
            <Button
              size="compact"
              onClick={onDismiss}
              data-testid="split-progress-dismiss"
            >
              Dismiss
            </Button>
          )}
        </div>
      </div>
    </Surface>
  );
}

function SplitResultView({
  map,
  canResume,
  onResume,
  onPlanNewSplit,
  onDiscard,
}: {
  map: SplitPrMap;
  canResume: boolean;
  onResume: () => void;
  onPlanNewSplit: () => void;
  onDiscard: () => void;
}): JSX.Element {
  return (
    <Surface
      variant="subtle"
      corner="8"
      padding="compact"
      data-testid="split-result"
    >
      <div className="flex flex-col gap-2">
        <SplitResultSummary map={map} />
        {(map.status === 'failed' || map.status === 'cancelled') && (
          <div className="flex flex-col gap-1.5">
            {canResume ? (
              <Button
                className="self-start"
                size="compact"
                onClick={onResume}
                data-testid="split-result-resume"
              >
                Resume split
              </Button>
            ) : (
              <>
                <p className="text-2xs fg-secondary">
                  Resuming needs the reviewed plan, which is no longer
                  available. Plan a new split to continue.
                </p>
                <Button
                  className="self-start"
                  size="compact"
                  onClick={onPlanNewSplit}
                  data-testid="split-result-replan"
                >
                  Plan new split
                </Button>
              </>
            )}
            <Button
              className="self-start"
              variant="ghost-destructive"
              size="compact"
              onClick={onDiscard}
              data-testid="split-pr-discard"
            >
              Discard split state
            </Button>
          </div>
        )}
      </div>
    </Surface>
  );
}

function SplitDiscardArtifacts({
  artifacts,
}: {
  artifacts: SplitPrDiscardResponse;
}): JSX.Element {
  const hasArtifacts =
    artifacts.branches.length > 0 || artifacts.prNumbers.length > 0;
  return (
    <Surface
      variant="subtle"
      corner="8"
      padding="tight"
      data-testid="split-pr-discard-artifacts"
    >
      <div className="flex flex-col text-2xs fg-secondary gap-1">
        <p className="fg-primary/80">Split state discarded.</p>
        {hasArtifacts ? (
          <>
            <p>
              These artifacts were left behind and can be cleaned up manually:
            </p>
            {artifacts.branches.length > 0 && (
              <p className="break-words">
                Branches: {artifacts.branches.join(', ')}
              </p>
            )}
            {artifacts.prNumbers.length > 0 && (
              <p className="break-words">
                PRs: {artifacts.prNumbers.map((n) => `#${n}`).join(', ')}
              </p>
            )}
          </>
        ) : (
          <EmptyStateText
            title="No branches or PRs were created yet — nothing to clean up."
            tone="inherit"
          />
        )}
      </div>
    </Surface>
  );
}

function SplitExecuteFailureNotice({
  failure,
  onDiscard,
  onDismiss,
}: {
  failure: {
    code?: SplitPrExecutionErrorCode;
    message: string;
    childIndex?: number;
    verifyTail?: string;
  };
  onDiscard: () => void;
  onDismiss: () => void;
}): JSX.Element {
  return (
    <Notice
      intent="attention"
      data-testid="split-pr-execute-failure"
      onDismiss={onDismiss}
      dismissLabel="Dismiss split failure notice"
      dismissTestId="split-pr-execute-failure-dismiss"
      {...(failure.code === 'plan_mismatch'
        ? {
            actions: (
              <NoticeButton
                variant="secondary"
                onClick={onDiscard}
                data-testid="split-pr-execute-failure-discard"
              >
                Discard split state
              </NoticeButton>
            ),
          }
        : {})}
    >
      <span
        className={`${POSTHOG_REPLAY_BLOCK_CLASS} whitespace-pre-wrap break-words`}
      >
        {failure.message}
      </span>
    </Notice>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function usePullRequestHeaderChrome({
  projectId,
  worktreeId,
}: PullRequestSectionProps): {
  subtitle: string;
  collapsedIconColor: CollapsedIconColor;
  hasContent: boolean;
} {
  const pairedReads = usePairedPullRequestReads(projectId);
  const key = worktreeKey(projectId, worktreeId);
  const {
    status,
    creating,
    splitting,
    creationProgress,
    planningSplit,
    splitProgress,
    splitResult,
    splitRefusal,
    splitExecuteFailure,
    discardedArtifacts,
  } = useGitHubStore(
    useShallow((state) => ({
      status: state.prStatuses[key],
      creating: state.creatingPr.has(key),
      splitting: state.splittingPr.has(key),
      creationProgress: state.creationProgress[key],
      planningSplit: state.planningSplitPr.has(key),
      splitProgress: state.splitPrProgress[key],
      splitResult: state.splitPrResults[key],
      splitRefusal: state.splitPrRefusals[key],
      splitExecuteFailure: state.splitPrExecuteFailures[key],
      discardedArtifacts: state.splitPrDiscardedArtifacts[key],
    })),
  );
  if (pairedReads === 'update')
    return {
      subtitle: 'Update needed',
      collapsedIconColor: 'muted',
      hasContent: true,
    };
  const count = countActivityPullRequests(status?.repos ?? []);
  return {
    subtitle: creating
      ? 'Creating pull request…'
      : splitting
        ? 'Splitting pull request…'
        : count > 0
          ? `${count} pull request${count === 1 ? '' : 's'}`
          : 'No pull request',
    collapsedIconColor: creating || splitting || count > 0 ? 'amber' : 'muted',
    hasContent:
      count > 0 ||
      creating ||
      creationProgress !== undefined ||
      planningSplit ||
      splitting ||
      (splitProgress?.length ?? 0) > 0 ||
      splitResult !== undefined ||
      splitRefusal !== undefined ||
      splitExecuteFailure !== undefined ||
      discardedArtifacts !== undefined,
  };
}

export function PullRequestSection({
  projectId,
  worktreeId,
}: PullRequestSectionProps): JSX.Element {
  const headerChrome = usePullRequestHeaderChrome({ projectId, worktreeId });
  const chrome = useActivitySectionChrome();
  const inCard = useInActivityCard();
  const key = worktreeKey(projectId, worktreeId);
  const prStatus = useGitHubStore((state) => state.prStatuses[key]);
  const paired = isPairedComputerTask(projectId);
  const pairedReads = usePairedPullRequestReads(projectId);
  usePairedPullRequestLoad(projectId, worktreeId);
  const isCreating = useGitHubStore((state) => state.creatingPr.has(key));
  const creationProgress = useGitHubStore(
    (state) => state.creationProgress[key],
  );
  const discardedArtifacts = useGitHubStore(
    (state) => state.splitPrDiscardedArtifacts[key] ?? null,
  );

  const {
    isPlanningSplit,
    isSplitting,
    splitPlan,
    splitProgress,
    splitResult,
    splitRefusal,
    splitExecuteFailure,
    splitLocked,
    splitWorkflowSession,
    gitActionInProgress,
    gitActionCancellationRequested,
  } = useGitHubStore(
    useShallow((state) => ({
      isPlanningSplit: state.planningSplitPr.has(key),
      isSplitting: state.splittingPr.has(key),
      splitPlan: state.splitPrPlans[key],
      splitProgress: state.splitPrProgress[key],
      splitResult: state.splitPrResults[key],
      splitRefusal: state.splitPrRefusals[key],
      splitExecuteFailure: state.splitPrExecuteFailures[key],
      splitLocked: state.splitLockedWorktrees.has(key),
      splitWorkflowSession: state.splitWorkflowSessions.has(key),
      gitActionInProgress: state.gitActionOperationIds[key] !== undefined,
      gitActionCancellationRequested:
        state.gitActionCancellationRequested.has(key),
    })),
  );
  const startSplitWorkflow = useGitHubStore(
    (state) => state.startSplitWorkflow,
  );
  const cancelSplitPr = useGitHubStore((state) => state.cancelSplitPr);
  const discardSplitPr = useGitHubStore((state) => state.discardSplitPr);
  const clearSplitPrDiscardedArtifacts = useGitHubStore(
    (state) => state.clearSplitPrDiscardedArtifacts,
  );
  const activeDiscardKeyRef = useRef<string | null>(key);
  const clearSplitPlan = useGitHubStore((state) => state.clearSplitPlan);
  const clearSplitExecuteFailure = useGitHubStore(
    (state) => state.clearSplitExecuteFailure,
  );
  const loadSplitPrMap = useGitHubStore((state) => state.loadSplitPrMap);
  const openSplitPreflight = useActivityStore(
    (state) => state.openSplitPreflight,
  );

  const { splitPrEnabled, splitPrThresholdLines } =
    useSplitPrGatingPreferences();
  const reviewApprovalRunOwner = useProjectReviewApprovalRunOwner(projectId);
  const isSingleRepoWorkspace = useProjectsStore(
    (state) =>
      state.projects.find((item) => item.id === projectId)?.type ===
      'single-repo',
  );
  const worktreeName =
    useProjectsStore((state) => {
      const project = state.projects.find((item) => item.id === projectId);
      return project && project.type !== 'cowork'
        ? project.worktrees.find((item) => item.uuid === worktreeId)
            ?.displayName
        : undefined;
    }) ?? 'Worktree';
  const diffStats = useProjectsStore(
    (state) => state.diffStats[createDiffStatsKey(projectId, worktreeId)],
  );

  useEffect(() => {
    if (!paired) void loadSplitPrMap(projectId, worktreeId);
  }, [loadSplitPrMap, paired, projectId, worktreeId]);

  const [splitOverlayDismissed, setSplitOverlayDismissed] = useState(false);
  const [failureModalDismissed, setFailureModalDismissed] = useState(false);
  const [interruptedModalDismissed, setInterruptedModalDismissed] =
    useState(false);

  useEffect(() => {
    setSplitOverlayDismissed(false);
    setFailureModalDismissed(false);
    setInterruptedModalDismissed(false);
  }, [key]);

  useEffect(() => {
    activeDiscardKeyRef.current = key;
    return (): void => {
      if (activeDiscardKeyRef.current === key) {
        activeDiscardKeyRef.current = null;
      }
      clearSplitPrDiscardedArtifacts(projectId, worktreeId);
    };
  }, [clearSplitPrDiscardedArtifacts, key, projectId, worktreeId]);

  useEffect(() => {
    if (splitExecuteFailure !== undefined) {
      setFailureModalDismissed(false);
    }
  }, [splitExecuteFailure]);

  useEffect(() => {
    if (isPlanningSplit) {
      clearSplitPrDiscardedArtifacts(projectId, worktreeId);
    }
  }, [clearSplitPrDiscardedArtifacts, isPlanningSplit, projectId, worktreeId]);

  useEffect(() => {
    if (isSplitting) {
      setSplitOverlayDismissed(false);
    }
  }, [isSplitting]);

  const splitEligibilityInputs = deriveSplitPrEligibilityInputs({
    prStatus,
    diffStats:
      diffStats !== undefined
        ? { insertions: diffStats.insertions, deletions: diffStats.deletions }
        : undefined,
    splitPrEnabled,
    thresholdLines: splitPrThresholdLines,
    isSingleRepo: isSingleRepoWorkspace,
  });
  const splitEligible = isSplitPrEligible(splitEligibilityInputs);
  const splitLineCount = splitPrLineCount(splitEligibilityInputs);
  const splitReadiness = useSplitPrReadiness(
    projectId,
    worktreeId,
    isSingleRepoWorkspace,
  );
  const splitBlocked = splitEligible && splitReadiness.blockers.length > 0;

  const splitEvents = useMemo(
    (): SplitPrProgressEvent[] => splitProgress ?? [],
    [splitProgress],
  );
  const splitProgressView = useMemo(
    () => buildSplitProgressView(splitEvents, isSplitting),
    [splitEvents, isSplitting],
  );

  const showSplitProgress =
    !splitOverlayDismissed &&
    (isSplitting ||
      (splitEvents.length > 0 && splitProgressView.terminal !== 'done'));
  const showSplitResult =
    splitResult !== undefined &&
    !isSplitting &&
    !showSplitProgress &&
    splitExecuteFailure === undefined;
  const showSplitButton =
    !paired &&
    splitEligible &&
    !isPlanningSplit &&
    !isSplitting &&
    !showSplitProgress &&
    splitPlan === undefined &&
    splitResult === undefined;

  const showFailureModal =
    splitExecuteFailure !== undefined &&
    !failureModalDismissed &&
    !splitLocked &&
    !splitWorkflowSession &&
    !isSplitting;
  const failureCanRecover = splitPlan !== undefined;

  const staleExecutingMap =
    splitResult !== undefined &&
    splitResult.status === 'executing' &&
    !splitLocked &&
    !splitWorkflowSession &&
    !isSplitting &&
    !isPlanningSplit &&
    splitExecuteFailure === undefined;
  const showInterruptedModal =
    staleExecutingMap && !interruptedModalDismissed && !showFailureModal;

  function handleInterruptedResume(): void {
    setInterruptedModalDismissed(true);
    clearSplitPrDiscardedArtifacts(projectId, worktreeId);
    openSplitPreflight(projectId, worktreeId);
  }

  useCurrentUiStateReporter('worktree.pullRequest', {
    gitActionInProgress,
    gitActionCancellationRequested,
    splitPrEligible: splitEligible,
    splitPrInProgress: isPlanningSplit || isSplitting,
    splitPrCompleted: splitResult !== undefined,
    splitWorkflowActive: splitLocked || splitWorkflowSession,
    splitPrFailureModalOpen: showFailureModal,
    splitPrInterruptedModalOpen: showInterruptedModal,
    splitPrBlockers: splitReadiness.blockers,
  });

  function handleSplitRetry(): void {
    if (splitPlan === undefined) return;
    setSplitOverlayDismissed(false);
    clearSplitPrDiscardedArtifacts(projectId, worktreeId);
    void startSplitWorkflow(projectId, worktreeId, {
      mode: 'resume',
      plan: splitPlan.plan,
      snapshot: splitPlan.snapshot,
    });
  }

  function handleFailureModalRetry(): void {
    if (splitPlan === undefined) return;
    setFailureModalDismissed(true);
    setSplitOverlayDismissed(false);
    clearSplitPrDiscardedArtifacts(projectId, worktreeId);
    void startSplitWorkflow(projectId, worktreeId, {
      mode: 'resume',
      plan: splitPlan.plan,
      snapshot: splitPlan.snapshot,
    });
  }

  function handleFailureModalEditPlan(): void {
    if (splitPlan === undefined) return;
    setFailureModalDismissed(true);
    setSplitOverlayDismissed(false);
    clearSplitPrDiscardedArtifacts(projectId, worktreeId);
    void startSplitWorkflow(projectId, worktreeId, { mode: 'review' });
  }

  function handlePlanSplit(): void {
    setFailureModalDismissed(true);
    setSplitOverlayDismissed(false);
    clearSplitPrDiscardedArtifacts(projectId, worktreeId);
    openSplitPreflight(projectId, worktreeId);
  }

  function handleEditPlan(): void {
    setSplitOverlayDismissed(false);
    clearSplitPrDiscardedArtifacts(projectId, worktreeId);
    if (splitPlan !== undefined) {
      void startSplitWorkflow(projectId, worktreeId, { mode: 'review' });
      return;
    }
    openSplitPreflight(projectId, worktreeId);
  }

  function handleDiscardSplit(): void {
    const requestKey = key;
    void discardSplitPr(projectId, worktreeId).then((result) => {
      if (result !== null && activeDiscardKeyRef.current !== requestKey) {
        clearSplitPrDiscardedArtifacts(projectId, worktreeId);
      }
    });
  }

  const bodyRepos = useMemo(() => prStatus?.repos.map(toBodyRepo), [prStatus]);

  const creationProgressPresent = creationProgress != null;
  const hasSplitUi =
    isPlanningSplit ||
    showSplitProgress ||
    showSplitResult ||
    splitRefusal !== undefined ||
    splitExecuteFailure !== undefined ||
    discardedArtifacts !== null;

  if (paired && pairedReads === 'update')
    return (
      <ActivitySection icon={<GitPullRequestIcon />} title="Pull requests">
        <PairedActivityUpdateNotice projectId={projectId} />
      </ActivitySection>
    );

  if (!isCreating && !creationProgressPresent && !prStatus && !hasSplitUi) {
    return <></>;
  }

  return (
    <ActivitySection
      icon={<GitPullRequestIcon />}
      title="Pull requests"
      subtitle={headerChrome.subtitle}
      collapsedIconColor={headerChrome.collapsedIconColor}
    >
      <div
        className={
          paired ? `contents ${POSTHOG_REPLAY_BLOCK_CLASS}` : 'contents'
        }
      >
        <PullRequestSectionBody
          extensionGap="item"
          repos={bodyRepos}
          isCreating={isCreating}
          creationProgress={creationProgress}
          framelessChecks={chrome === 'frameless'}
          renderReviewNotice={(repo) =>
            repo.status === null ? null : (
              <PullRequestReviewApprovalNotice
                runOwner={reviewApprovalRunOwner}
                prUrl={repo.status.prUrl}
                prState={repo.status.state}
                brandName={brandText.appName}
              />
            )
          }
        >
          {splitRefusal !== undefined && (
            <Notice
              intent="attention"
              data-testid="split-pr-refusal"
              onDismiss={() => clearSplitPlan(projectId, worktreeId)}
              dismissLabel="Dismiss split refusal notice"
              dismissTestId="split-pr-refusal-dismiss"
            >
              <Stack gap="tight">
                <span className="whitespace-pre-wrap break-words">
                  {getSplitRefusalCopy(splitRefusal)}
                </span>
                {splitRefusal.issues !== undefined &&
                  splitRefusal.issues.length > 0 && (
                    <ul
                      data-testid="split-pr-refusal-issues"
                      className="flex flex-col list-disc pl-4 gap-0.5"
                    >
                      {splitRefusal.issues
                        .slice(0, SPLIT_PR_REFUSAL_ISSUES_DISPLAY_CAP)
                        .map((issue, index) => (
                          <li
                            key={`${issue.code}-${issue.childIndex ?? ''}-${issue.file ?? ''}-${issue.hunkIndex ?? ''}-${index}`}
                            className="whitespace-pre-wrap break-words"
                          >
                            {formatSplitPlanIssue(issue)}
                          </li>
                        ))}
                      {splitRefusal.issues.length >
                        SPLIT_PR_REFUSAL_ISSUES_DISPLAY_CAP && (
                        <li
                          data-testid="split-pr-refusal-issues-more"
                          className="fg-secondary"
                        >
                          +
                          {splitRefusal.issues.length -
                            SPLIT_PR_REFUSAL_ISSUES_DISPLAY_CAP}{' '}
                          more
                        </li>
                      )}
                    </ul>
                  )}
              </Stack>
            </Notice>
          )}
          {splitExecuteFailure !== undefined && (
            <SplitExecuteFailureNotice
              failure={splitExecuteFailure}
              onDiscard={handleDiscardSplit}
              onDismiss={() => clearSplitExecuteFailure(projectId, worktreeId)}
            />
          )}
          {isPlanningSplit && inCard ? (
            <ActivityCardItem
              icon={<StatusGlyph state="running" />}
              label="Analyzing PR diff…"
              testId="split-pr-planning"
            />
          ) : null}
          {isPlanningSplit && !inCard && (
            <div
              data-testid="split-pr-planning"
              className="flex items-center gap-2 text-xs fg-secondary"
            >
              <LoadingSpinner />
              <span>Analyzing PR diff…</span>
            </div>
          )}
          {showSplitProgress && (
            <SplitProgressOverlay
              view={splitProgressView}
              isSplitting={isSplitting}
              canRetry={splitPlan !== undefined}
              canEditPlan={splitPlan !== undefined}
              onCancel={() => void cancelSplitPr(projectId, worktreeId)}
              onRetry={handleSplitRetry}
              onEditPlan={handleEditPlan}
              onDismiss={() => setSplitOverlayDismissed(true)}
            />
          )}
          {showSplitResult && splitResult !== undefined && (
            <SplitResultView
              map={splitResult}
              canResume={splitPlan !== undefined}
              onResume={handleSplitRetry}
              onPlanNewSplit={handlePlanSplit}
              onDiscard={handleDiscardSplit}
            />
          )}
          {discardedArtifacts !== null && (
            <SplitDiscardArtifacts artifacts={discardedArtifacts} />
          )}
          {showSplitButton && inCard ? (
            <ActivityCardItem
              icon={<BranchIcon />}
              label="Split PR"
              title={
                splitBlocked
                  ? splitReadiness.blockers
                      .map((blocker) => SPLIT_PR_BLOCKER_COPY[blocker])
                      .join('\n')
                  : undefined
              }
              onClick={() => openSplitPreflight(projectId, worktreeId)}
              disabled={splitBlocked}
              testId="split-pr-button"
            >
              {splitLineCount !== undefined ? (
                <ActivityCardState>
                  {`${splitLineCount.toLocaleString()} lines`}
                </ActivityCardState>
              ) : null}
            </ActivityCardItem>
          ) : null}
          {showSplitButton && !inCard && (
            <div>
              {splitBlocked ? (
                <Tooltip
                  label={splitReadiness.blockers
                    .map((blocker) => SPLIT_PR_BLOCKER_COPY[blocker])
                    .join(' ')}
                >
                  <Button size="compact" disabled data-testid="split-pr-button">
                    <SplitPrIcon size="sm" />
                    Split PR
                    {splitLineCount !== undefined
                      ? ` (${splitLineCount.toLocaleString()} changed lines)`
                      : ''}
                  </Button>
                </Tooltip>
              ) : (
                <Button
                  size="compact"
                  onClick={() => openSplitPreflight(projectId, worktreeId)}
                  data-testid="split-pr-button"
                >
                  <SplitPrIcon size="sm" />
                  Split PR
                  {splitLineCount !== undefined
                    ? ` (${splitLineCount.toLocaleString()} changed lines)`
                    : ''}
                </Button>
              )}
            </div>
          )}
          {showFailureModal && splitExecuteFailure !== undefined && (
            <SplitFailureModal
              worktreeName={worktreeName}
              failure={splitExecuteFailure}
              canRecover={failureCanRecover}
              onLeave={() => setFailureModalDismissed(true)}
              onRetry={handleFailureModalRetry}
              onEditPlan={handleFailureModalEditPlan}
              onDiscard={handleDiscardSplit}
              onPlanNew={handlePlanSplit}
            />
          )}
          {showInterruptedModal && splitResult !== undefined && (
            <SplitInterruptedModal
              worktreeName={worktreeName}
              childTotal={splitResult.children.length}
              onResume={handleInterruptedResume}
              onDiscard={handleDiscardSplit}
              onDismiss={() => setInterruptedModalDismissed(true)}
            />
          )}
        </PullRequestSectionBody>
      </div>
    </ActivitySection>
  );
}
