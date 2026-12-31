import { WorkingBranch } from '@canopy/ui-app';
import {
  ActivityCardItem,
  ActivityCardShowMore,
  ActivityCardIconAction,
} from '@canopy/ui-shared/components';
import { ChevronDownIcon } from '@canopy/ui-shared/icons/AppIcons';
import { BaseBranchOptions } from '../worktree/BaseBranchOptions';
import { ControlButton } from '@canopy/ui-shared/components';
import { Surface } from '@canopy/ui-shared/components';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import {
  inlineFailure,
  inputFailure,
  type InlineFailure,
} from '@/lib/inline-app-error';
import { branchRenameRefusalText } from '@/lib/branch-rename-refusal';
import { branchNameProblem } from '@canopy/protocol/worktree-branch-names';
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type JSX,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import { useShallow } from 'zustand/shallow';
import {
  gitActionFailureRaiser,
  useGitHubStore,
  worktreeKey,
} from '@/stores/githubStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useActivityStore } from '@/stores/activityStore';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { BranchNotRenamedWarning } from './BranchNotRenamedWarning';
import { GitActionProgressTooltip } from './GitActionProgressTooltip';
import { shouldWarnBranchNotRenamed } from '@/lib/branchRenameWarning';
import {
  repoCanMergeLocalBranch,
  repoRequiresCommitOnly,
} from '@/lib/githubBranchActions';
import {
  AlignBaseBranchConfirmation,
  BaseBranchDriftWarning,
  HEADER_PRIORITY,
  PullRequestActions,
  PullRequestCreateAction,
  planPullRequestActions,
  type PullRequestActionRequest,
  type PullRequestActionsActivity,
  type PullRequestActionsFacts,
  type PullRequestActionsPr,
  type PullRequestActionsRepo,
  type PullRequestBranchFacts,
  type PullRequestProgressRenderer,
  type PullRequestProgressTarget,
} from '@canopy/ui-app/pull-requests';
import type {
  AppAdvisorJson,
  BranchEntry,
  RepoBranchInfo,
} from '@canopy/desktop-shared/types';
import { isDefaultWorktreeBranchName } from '@canopy/desktop-shared/lib/default-worktree-branch';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import type { MergePrVerifiedRepo } from '@canopy/desktop-shared/types/github';
import {
  SPLIT_PR_BLOCKER_COPY,
  hasUnresolvedReviewThreads,
  isPrInMergeQueue,
  type PrStatusData,
  type WorktreePrStatus,
} from '@canopy/desktop-shared/types/github';
import { isPrReadyToMerge } from '@/lib/pr-mergeability';
import {
  buildHookEntries,
  isPrHookActiveForRepo,
} from '@/components/activity/hook-utils';
import { useMergeQueueAgentHandling } from '@/hooks/useMergeQueueAgentHandling';
import { resolvePrMergeRoute, type PrMergeRoute } from './mergeButtonRoute';
import {
  Stack,
  ActionMenuRowStyle,
  Button,
  ConfirmDialog,
  MenuItem,
  MenuItemIcon,
  Menu,
  InlineTextInput,
  Tooltip,
  type WorktreeRowPrStatus,
} from '@canopy/ui-shared/components';
import {
  BranchIcon,
  CheckIcon,
  ChevronRightMediumIcon,
  CopyIcon,
  InfoIcon,
  PencilIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { mergeQueueBadgeFields } from '@/components/worktree/worktreePrBadge';
import { MergeQueueStatusControl } from './MergeQueueStatusControl';
import type { QueuedPullRequest } from './mergeQueueStatusModel';
import { ArchivedChatsControl } from '@/components/chat/ArchivedChatsControl';

import { ProjectIcon } from '@/components/shared/ProjectIcon';
import { useTopBarLeadingInsetClassName } from '@/components/panels/useTopBarLeadingInsetClassName';
import { useClipboardCopy } from '@/hooks/useClipboardCopy';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import {
  useBaseBranchAlignmentStore,
  type BaseBranchAlignmentDrift,
} from '@/stores/baseBranchAlignmentStore';
import {
  collapseBranchDuplicates,
  findBranchPresence,
  preserveBranchOption,
} from '@/components/worktree/branch-options';
import { Picker } from '@canopy/ui-shared';
import {
  HoverCard,
  type HoverCardTriggerProps,
} from '@canopy/ui-shared/components';
import { setWorktreeBaseBranch } from '@/lib/setWorktreeBaseBranch';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import {
  isWorktreeSurfaceVisible,
  useIsWorktreeSurfaceVisible,
} from '@/lib/worktreeSurfaceVisibility';
import type { BaseBranchChangeChoice } from '@/stores/baseBranchChangeStore';
import { useSplitPrReadiness } from '@/hooks/useSplitPrReadiness';
import { WorktreeBranchTargetPicker } from '@/components/home/HomeBranchPicker';
import { useWorktreeBranchChange } from './useWorktreeBranchChange';
import { LocalOnlyMergeConfirmationModal } from './LocalOnlyMergeConfirmationModal';
import { PrMergeWarningModal } from './PrMergeWarningModal';
import { PrMergeMultiRepoModal } from './PrMergeMultiRepoModal';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { useWorktreeEffective } from '@/hooks/useWorktreeEffective';

function resolveBaseBranchLabel(
  isMultiRepo: boolean,
  baseBranch: string | null | undefined,
  repoBranches: RepoBranchInfo[] | undefined,
): string | null {
  if (isMultiRepo && repoBranches && repoBranches.length > 0) {
    const bases = Array.from(
      new Set(
        repoBranches
          .map((rb) => rb.baseBranch)
          .filter((b): b is string => Boolean(b)),
      ),
    );
    if (bases.length === 1) return bases[0];
    if (bases.length > 1) return 'Multiple bases';
    return null;
  }
  return baseBranch ?? null;
}

type BaseBranchDrift = BaseBranchAlignmentDrift;

function areBaseBranchDriftsEqual(
  left: BaseBranchDrift[],
  right: BaseBranchDrift[],
): boolean {
  if (left.length !== right.length) return false;
  const rightByRepo = new Map(right.map((drift) => [drift.repoId, drift]));
  return left.every((drift) => {
    const candidate = rightByRepo.get(drift.repoId);
    return (
      candidate?.repoName === drift.repoName &&
      candidate.localBaseBranch === drift.localBaseBranch &&
      candidate.prBaseBranch === drift.prBaseBranch &&
      candidate.prNumber === drift.prNumber
    );
  });
}

interface PendingPrBaseUpdate {
  projectId: string;
  worktreeId: string;
  prNumber: number;
  previousBaseBranch: string;
  targetBaseBranch: string;
}

interface BaseBranchDriftPartition {
  conflicting: BaseBranchDrift[];
  adoptable: BaseBranchDrift[];
}

const EMPTY_BASE_BRANCH_DRIFT_PARTITION: BaseBranchDriftPartition = {
  conflicting: [],
  adoptable: [],
};

function hasExplicitTrackedBase(
  isMultiRepo: boolean,
  repoId: string,
  trackedBaseBranch: string | null | undefined,
  trackedRepoBaseBranches: Record<string, string> | undefined,
): boolean {
  const tracked = isMultiRepo
    ? trackedRepoBaseBranches?.[repoId]
    : trackedBaseBranch;
  return typeof tracked === 'string' && tracked.trim().length > 0;
}

function isBaseBranchDriftLive(
  drift: BaseBranchDrift,
  pendingPrBaseUpdate: PendingPrBaseUpdate | null,
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    !pendingPrBaseUpdate ||
    pendingPrBaseUpdate.projectId !== projectId ||
    pendingPrBaseUpdate.worktreeId !== worktreeId ||
    drift.prNumber !== pendingPrBaseUpdate.prNumber ||
    drift.localBaseBranch !== pendingPrBaseUpdate.targetBaseBranch ||
    drift.prBaseBranch !== pendingPrBaseUpdate.previousBaseBranch
  );
}

function resolveBaseBranchDrifts({
  prStatus,
  isMultiRepo,
  baseBranch,
  repoBranches,
  trackedBaseBranch,
  trackedRepoBaseBranches,
}: {
  prStatus: WorktreePrStatus | null | undefined;
  isMultiRepo: boolean;
  baseBranch: string | null | undefined;
  repoBranches: RepoBranchInfo[] | undefined;
  trackedBaseBranch: string | null | undefined;
  trackedRepoBaseBranches: Record<string, string> | undefined;
}): BaseBranchDriftPartition {
  if (!prStatus) return EMPTY_BASE_BRANCH_DRIFT_PARTITION;

  const conflicting: BaseBranchDrift[] = [];
  const adoptable: BaseBranchDrift[] = [];

  for (const repo of prStatus.repos) {
    const status = repo.status;
    if (
      !status ||
      (status.state !== 'open' && status.state !== 'draft') ||
      !status.baseRefName
    ) {
      continue;
    }

    const repoBranch = repoBranches?.find(
      (candidate) => candidate.repoId === repo.repoId,
    );
    const localBaseBranch = (
      isMultiRepo
        ? repoBranch?.baseBranch
        : (baseBranch ?? repoBranch?.baseBranch)
    )?.trim();
    const prBaseBranch = status.baseRefName.trim();
    if (!localBaseBranch || !prBaseBranch || localBaseBranch === prBaseBranch) {
      continue;
    }

    const drift: BaseBranchDrift = {
      repoId: repo.repoId,
      repoName: repo.repoName,
      localBaseBranch,
      prBaseBranch,
      prNumber: status.prNumber,
    };
    if (
      hasExplicitTrackedBase(
        isMultiRepo,
        repo.repoId,
        trackedBaseBranch,
        trackedRepoBaseBranches,
      )
    ) {
      conflicting.push(drift);
    } else {
      adoptable.push(drift);
    }
  }

  return { conflicting, adoptable };
}

const NEW_BRANCH_DISPLAY_NAME = 'New branch';

function resolveBranchLabel(
  isMultiRepo: boolean,
  worktreeName: string,
  worktreeBranchName: string,
  repoBranches: RepoBranchInfo[] | undefined,
): { label: string; rawLabel: string; hasMultiple: boolean } {
  const toLabel = (branchName: string): string =>
    isDefaultWorktreeBranchName(branchName, worktreeName)
      ? NEW_BRANCH_DISPLAY_NAME
      : branchName;

  if (isMultiRepo && repoBranches && repoBranches.length > 0) {
    const unique = new Set(repoBranches.map((rb) => rb.branch));
    if (unique.size === 1) {
      const branchName = repoBranches[0].branch;
      return {
        label: toLabel(branchName),
        rawLabel: branchName,
        hasMultiple: false,
      };
    }
    return {
      label: 'Multiple branches',
      rawLabel: 'Multiple branches',
      hasMultiple: true,
    };
  }
  return {
    label: toLabel(worktreeBranchName),
    rawLabel: worktreeBranchName,
    hasMultiple: false,
  };
}

function RepoBranchesCard({
  repoBranches,
}: {
  repoBranches: RepoBranchInfo[];
}): JSX.Element {
  return (
    <div className="flex flex-col gap-1.5 min-w-60 max-w-120">
      <div className="text-3xs font-medium fg-secondary">Repo branches</div>
      <Stack gap="tight">
        {repoBranches.map((rb) => (
          <div
            key={rb.repoId}
            className="grid items-center gap-1.5 text-xs"
            style={{ gridTemplateColumns: '2fr auto 2fr auto 2fr' }}
          >
            <span className="min-w-0 truncate fg-primary">{rb.repoName}</span>
            <span className="shrink-0 fg-secondary/50">{'\u2192'}</span>
            <span
              className={`${POSTHOG_REPLAY_MASK_CLASS} min-w-0 truncate fg-secondary`}
            >
              {rb.branch}
            </span>
            <span className="shrink-0 fg-secondary/50">{'\u2192'}</span>
            <span className="min-w-0 truncate fg-secondary">
              {rb.baseBranch ?? '\u2014'}
            </span>
          </div>
        ))}
      </Stack>
    </div>
  );
}

function branchLabelInsideTrigger(trigger: HTMLElement): Element | null {
  return trigger.firstElementChild;
}

function RepoBranchesHoverCard({
  repoBranches,
  children,
}: {
  repoBranches: RepoBranchInfo[];
  children: ReactElement<HoverCardTriggerProps>;
}): JSX.Element {
  return (
    <HoverCard
      triggerDisplay="contents"
      getPlacementAnchor={branchLabelInsideTrigger}
      elevation="menu"
      surfacePadding="card"
      surfaceClassName="w-max max-w-120"
      dataTestId="pr-status-bar-repo-branches"
      content={<RepoBranchesCard repoBranches={repoBranches} />}
    >
      {children}
    </HoverCard>
  );
}

function toPrBadgeTooltipStatus(status: PrStatusData): WorktreeRowPrStatus {
  return {
    state: status.state,
    checkStatus: status.checkStatus,
    reviewStatus: status.reviewStatus,
    isMergeReady: isPrReadyToMerge(status),
    url: status.prUrl,
    label: `PR #${status.prNumber}`,
    title: status.title,
    ...(status.body ? { description: status.body } : {}),
    ciStatus: status.checkStatus,
    unresolvedCommentCount: status.unresolvedReviewThreadCount ?? 0,
    hasConflicts: status.hasConflicts,
    ...mergeQueueBadgeFields(status),
  };
}

const DESKTOP_PR_AGENT_HELPERS =
  ipcCanopyClient.capabilities.worktreePrAgentHelpers === true;

function toHeaderPr(
  status: PrStatusData,
  mergeRoute: PrMergeRoute,
): PullRequestActionsPr {
  const position = status.mergeQueue?.position;
  return {
    number: status.prNumber,
    url: status.prUrl,
    state: status.state,
    checkStatus: status.checkStatus,
    checkDetails: status.checkDetails,
    readyToMerge: isPrReadyToMerge(status),
    inMergeQueue: isPrInMergeQueue(status),
    ...(typeof position === 'number' ? { mergeQueuePosition: position } : {}),
    hasConflicts: status.hasConflicts === true,
    reviewThreadsWarning:
      status.unresolvedReviewThreadCount === undefined ||
      hasUnresolvedReviewThreads(status),
    mergeRoute,
    reviewStatus: status.reviewStatus,
    tooltip: toPrBadgeTooltipStatus(status),
  };
}

const branchListCache = new Map<string, BranchEntry[]>();

function BaseBranchDropdownPortal({
  anchorRef,
  projectId,
  worktreeId,
  currentValue,
  onSelect,
  onClose,
}: {
  anchorRef: RefObject<HTMLButtonElement | null>;
  projectId: string;
  worktreeId: string;
  currentValue: string | null;
  onSelect: (
    branchName: string,
    presence: { existsLocally: boolean; existsInRemote: boolean },
  ) => void;
  onClose: () => void;
}): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null);
  const menuId = useId();
  const [branches, setBranches] = useState<BranchEntry[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect((): void => {
    const cacheKey = `${projectId}/${worktreeId}`;
    const cached = branchListCache.get(cacheKey);
    if (cached) {
      setBranches(cached);
      setLoading(false);
    } else {
      setLoading(true);
    }
    void window.api
      .listBranches({ projectId, worktreeId })
      .then((resp) => {
        if (resp.branches) {
          branchListCache.set(cacheKey, resp.branches);
          setBranches(resp.branches);
        }
      })
      .finally(() => setLoading(false));
  }, [projectId, worktreeId]);

  const collapsed = useMemo(
    () =>
      preserveBranchOption(collapseBranchDuplicates(branches), currentValue),
    [branches, currentValue],
  );
  const handleSelect = (branchName: string): void => {
    const presence = findBranchPresence(branches, branchName);
    onSelect(branchName, {
      existsLocally: presence.hasLocalRef,
      existsInRemote: presence.hasRemoteRef,
    });
  };

  return (
    <Picker
      id={menuId}
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      anchorRef={anchorRef}
      placement="bottom-left"
      minimumWidth="260px"
      heightLimit={280}
      interaction="manual"
      initialFocusRef={inputRef}
      role="dialog"
      aria-modal="false"
      aria-label="Base branch selector"
      data-testid="pr-status-base-branch-menu"
    >
      <BaseBranchOptions
        branches={collapsed}
        currentValue={currentValue}
        inputRef={inputRef}
        loading={loading}
        onPick={handleSelect}
        onEscape={() => {
          onClose();
          anchorRef.current?.focus();
        }}
      />
    </Picker>
  );
}

function UpdatePrBaseConfirmation({
  newBaseBranch,
  onConfirm,
  onDecline,
  onClose,
}: {
  newBaseBranch: string;
  onConfirm: () => void;
  onDecline: () => void;
  onClose: () => void;
}): JSX.Element {
  return (
    <ConfirmDialog
      title="Update PR base branch?"
      message={
        <>
          This worktree has an open PR. Would you also like to update the PR
          base branch to <strong>{newBaseBranch}</strong>?
        </>
      }
      confirmLabel="Yes, update PR"
      onConfirm={onConfirm}
      secondaryAction={{ label: 'No, just locally', onSelect: onDecline }}
      onCancel={onClose}
      dataTestId="pr-status-update-pr-base-confirmation"
    />
  );
}

interface PrStatusBarProps {
  renderWorkspace?: (parts: {
    projectSettings: ReactNode;
    branchControl: ReactNode;
    baseBranch?: {
      label: ReactNode;
      accessory: ReactNode;
      onClick?: () => void;
      triggerRef?: RefObject<HTMLButtonElement | null>;
      expanded?: boolean;
    };
    pullRequestActions: ReactNode;
    gitActions: ReactNode;
    branch: string;
    branches?: readonly RepoBranchInfo[];
  }) => ReactNode;
  projectId: string;
  worktreeId: string;
  viewModeReady: boolean;
}

const EMPTY_PAUSED_HOOK_KEYS: readonly string[] = [];

function repoHasOpenPr(repo: WorktreePrStatus['repos'][number]): boolean {
  return repo.status?.state === 'open' || repo.status?.state === 'draft';
}

const BRANCH_LABEL = 'min-w-0 truncate';

const BASE_BRANCH_ITEM = 'min-w-14';

const BASE_BRANCH_GROUP =
  'hidden @[420px]/topbar:inline-flex min-w-18 items-center gap-1.5 shrink-6';

function isPrMergeWarningSurfaceVisible(
  projectId: string,
  worktreeId: string,
  isMounted: boolean,
): boolean {
  return isMounted && isWorktreeSurfaceVisible(projectId, worktreeId);
}

export const PrStatusBar = memo(function PrStatusBar({
  projectId,
  worktreeId,
  viewModeReady,
  renderWorkspace,
}: PrStatusBarProps): JSX.Element {
  useWorktreeEffective(projectId, worktreeId);
  const key = `${projectId}/${worktreeId}`;
  const leadingInsetClassName = useTopBarLeadingInsetClassName();
  const activePage = useNavigationStore((state) => state.activePage);
  const settingsOpen = useNavigationStore((state) => state.settingsOpen);
  const selectedProjectId = useChatStore(
    (state) => state.selectedWorktree?.projectId,
  );
  const selectedWorktreeId = useChatStore(
    (state) => state.selectedWorktree?.worktreeId,
  );

  const {
    prStatus,
    creatingPr,
    createPr,
    committingAndPushing,
    mergingLocalBranches,
    mergingPr,
    mergePr,
    gitStatsRefreshing,
    gitActionCancellationRequested,
    mergePrRefreshing,
    activeBranchSyncAction,
    commitReviewPending,
    prMergeWarning,
    openPrMergeWarning,
    clearPrMergeWarning,
  } = useGitHubStore(
    useShallow((state) => ({
      prStatus: state.prStatuses[key],
      creatingPr: state.creatingPr.has(key),
      createPr: state.createPr,
      committingAndPushing: state.committingAndPushing.has(key),
      mergingLocalBranches: state.mergingLocalBranches.has(key),
      mergingPr: state.mergingPr.has(key),
      mergePr: state.mergePr,
      gitStatsRefreshing: state.gitStatsRefreshing.has(key),
      gitActionCancellationRequested:
        state.gitActionCancellationRequested.has(key),
      mergePrRefreshing:
        state.mergePrProgress[key]?.currentPhase === 'refreshing_pr_status',
      activeBranchSyncAction: state.activeBranchSyncAction[key],
      commitReviewPending: Boolean(state.commitReviewPending[key]),
      prMergeWarning: state.prMergeWarnings[key] ?? null,
      openPrMergeWarning: state.openPrMergeWarning,
      clearPrMergeWarning: state.clearPrMergeWarning,
    })),
  );

  const {
    projectName,
    worktreeName,
    projectType,
    projectColor,
    projectTemporary,
    projectRepoPath,
    hasCommitsAhead,
    baseBranch,
    repoBranches,
    uncommittedChanges,
    hasRemoteTracking,
    hasOriginRemote,
    hasUnpushedCommits,
    hasUnpulledCommits,
    hasBranchBeenPushed,
    baseBranchExistsLocally,
    baseBranchExistsInRemote,
    trackedBaseBranch,
    trackedRepoBaseBranches,
  } = useProjectsStore(
    useShallow((state) => {
      const project = state.projects.find((p) => p.id === projectId);
      const trackedWorktree =
        project && project.type !== 'cowork'
          ? project.worktrees.find((w) => w.uuid === worktreeId)
          : undefined;
      return {
        projectName: project?.name ?? projectId,
        worktreeName: trackedWorktree
          ? worktreeNameOf(trackedWorktree)
          : worktreeId,
        projectType: project?.type,
        projectColor: project?.color,
        projectTemporary:
          project?.type === 'multi-repo' && project.temporary === true,
        projectRepoPath:
          project?.type === 'single-repo' ? project.repoPath : undefined,
        hasCommitsAhead: state.commitsAhead[key] ?? false,
        baseBranch: state.baseBranches[key],
        repoBranches: state.repoBranches[key],
        uncommittedChanges: state.uncommittedChanges[key] ?? false,
        hasRemoteTracking: state.hasRemoteTracking[key] ?? false,
        hasOriginRemote: state.hasOriginRemote[key] ?? true,
        hasUnpushedCommits: state.hasUnpushedCommits[key] ?? false,
        hasUnpulledCommits: state.hasUnpulledCommits[key] ?? false,
        hasBranchBeenPushed: state.hasBranchBeenPushed[key] ?? false,
        baseBranchExistsLocally: state.baseBranchExistsLocally[key] ?? false,
        baseBranchExistsInRemote: state.baseBranchExistsInRemote[key] ?? false,
        trackedBaseBranch: trackedWorktree?.trackedBaseBranch,
        trackedRepoBaseBranches: trackedWorktree?.trackedRepoBaseBranches,
      };
    }),
  );
  const worktreeBranchName = useProjectsStore((state) => {
    const project = state.projects.find((p) => p.id === projectId);
    const wt =
      project && project.type !== 'cowork'
        ? project.worktrees.find((w) => w.uuid === worktreeId)
        : undefined;
    return wt?.branchName ?? '';
  });
  const requestBranchRename = useProjectsStore(
    (state) => state.requestBranchRename,
  );
  const requestBranchInfo = useProjectsStore(
    (state) => state.requestBranchInfo,
  );
  const setTrackedBaseBranch = useProjectsStore(
    (state) => state.setTrackedBaseBranch,
  );
  const isSingleRepoWorkspace = useProjectsStore(
    (state) =>
      state.projects.find((project) => project.id === projectId)?.type ===
      'single-repo',
  );
  const splitPrReadiness = useSplitPrReadiness(
    projectId,
    worktreeId,
    isSingleRepoWorkspace,
  );
  const headerSplitPr = useMemo(
    (): PullRequestActionsFacts['splitPr'] =>
      !splitPrReadiness.eligible
        ? null
        : splitPrReadiness.blockers.length === 0
          ? {}
          : {
              blockedReason: splitPrReadiness.blockers
                .map((blocker) => SPLIT_PR_BLOCKER_COPY[blocker])
                .join('\n'),
            },
    [splitPrReadiness],
  );

  const openSplitPreflight = useActivityStore(
    (state) => state.openSplitPreflight,
  );
  const { panelExpanded, setPanelExpanded } = useActivityStore(
    useShallow((state) => ({
      panelExpanded: state.panelExpanded,
      setPanelExpanded: state.setPanelExpanded,
    })),
  );

  const isMultiRepo =
    projectType === 'multi-repo' ||
    (prStatus
      ? prStatus.repos.length > 1
      : repoBranches
        ? repoBranches.length > 1
        : false);

  const mergeQueueAgentHandling = useMergeQueueAgentHandling();
  const { hookProject, appliedProjectWorktreeHooks, pausedHookKeys } =
    useProjectsStore(
      useShallow((state) => {
        const project = state.projects.find((p) => p.id === projectId);
        const worktree =
          project && project.type !== 'cowork'
            ? project.worktrees.find((w) => w.uuid === worktreeId)
            : undefined;
        return {
          hookProject: project,
          appliedProjectWorktreeHooks: state.appliedProjectWorktreeHooks,
          pausedHookKeys: worktree?.pausedHookKeys ?? EMPTY_PAUSED_HOOK_KEYS,
        };
      }),
    );
  const hookEntries = useMemo(
    () =>
      hookProject
        ? buildHookEntries(hookProject, worktreeId, appliedProjectWorktreeHooks)
        : [],
    [hookProject, worktreeId, appliedProjectWorktreeHooks],
  );
  const prMergeRoute = useCallback(
    (repo: WorktreePrStatus['repos'][number]): PrMergeRoute =>
      repo.status
        ? resolvePrMergeRoute({
            status: repo.status,
            handling: mergeQueueAgentHandling,
            queueRemovedHookActive: isPrHookActiveForRepo({
              entries: hookEntries,
              pausedHookKeys,
              isMultiRepo,
              repoId: repo.repoId,
              triggerName: 'pr:queue:removed',
            }),
          })
        : 'direct',
    [mergeQueueAgentHandling, hookEntries, pausedHookKeys, isMultiRepo],
  );

  const singleRepoSyntheticBranch = useMemo<RepoBranchInfo | undefined>(() => {
    if (isMultiRepo) return undefined;
    const resolvedRepo = prStatus?.repos[0];
    return {
      repoId: resolvedRepo?.repoId ?? projectId,
      repoName: resolvedRepo?.repoName ?? projectName,
      branch: worktreeBranchName,
      baseBranch,
      hasUncommittedChanges: uncommittedChanges,
      hasUnpushedCommits,
      hasUnpulledCommits,
      commitsAhead: hasCommitsAhead,
      hasRemoteTrackingBranch: hasRemoteTracking,
      hasOriginRemote,
      hasBranchBeenPushed,
      baseBranchExistsLocally,
      baseBranchExistsInRemote,
    };
  }, [
    isMultiRepo,
    prStatus,
    projectId,
    projectName,
    worktreeBranchName,
    baseBranch,
    uncommittedChanges,
    hasUnpushedCommits,
    hasUnpulledCommits,
    hasCommitsAhead,
    hasRemoteTracking,
    hasOriginRemote,
    hasBranchBeenPushed,
    baseBranchExistsLocally,
    baseBranchExistsInRemote,
  ]);

  const branchInfo = useMemo(
    () =>
      resolveBranchLabel(
        isMultiRepo,
        worktreeName,
        worktreeBranchName,
        repoBranches,
      ),
    [isMultiRepo, worktreeName, worktreeBranchName, repoBranches],
  );
  const currentBranchDisplay = branchInfo.label;
  const currentBranchRawLabel = branchInfo.rawLabel;
  const hasMultipleBranches = branchInfo.hasMultiple;

  const baseBranchDisplay = useMemo(
    () => resolveBaseBranchLabel(isMultiRepo, baseBranch, repoBranches),
    [isMultiRepo, baseBranch, repoBranches],
  );
  const hasMultipleBases = baseBranchDisplay === 'Multiple bases';

  const openPrRepos = useMemo(
    () => (prStatus ? prStatus.repos.filter(repoHasOpenPr) : []),
    [prStatus],
  );
  const queuedPullRequests = useMemo(
    (): QueuedPullRequest[] =>
      openPrRepos.flatMap((repo) =>
        repo.status != null && isPrInMergeQueue(repo.status)
          ? [
              {
                repoId: repo.repoId,
                repoName: repo.repoName,
                status: repo.status,
              },
            ]
          : [],
      ),
    [openPrRepos],
  );
  const renderMergeQueueStatus = useCallback(
    (): JSX.Element => (
      <MergeQueueStatusControl pullRequests={queuedPullRequests} />
    ),
    [queuedPullRequests],
  );
  const baseBranchDriftPartition = useMemo(
    () =>
      resolveBaseBranchDrifts({
        prStatus,
        isMultiRepo,
        baseBranch,
        repoBranches,
        trackedBaseBranch,
        trackedRepoBaseBranches,
      }),
    [
      prStatus,
      isMultiRepo,
      baseBranch,
      repoBranches,
      trackedBaseBranch,
      trackedRepoBaseBranches,
    ],
  );
  const baseBranchDrifts = baseBranchDriftPartition.conflicting;
  const adoptableBaseBranchDrifts = baseBranchDriftPartition.adoptable;
  const mergeableOpenPrRepos = useMemo(
    () =>
      openPrRepos.filter(
        (repo) => repo.status != null && isPrReadyToMerge(repo.status),
      ),
    [openPrRepos],
  );
  const conflictingOpenPrRepos = useMemo(
    () => openPrRepos.filter((repo) => repo.status?.hasConflicts === true),
    [openPrRepos],
  );
  const ciFailingRepo = useMemo(
    () =>
      openPrRepos.find((repo) =>
        repo.status?.checkDetails.some((detail) => detail.status === 'failing'),
      ),
    [openPrRepos],
  );
  const localOnlyCommitRepoIds = useMemo<string[]>(() => {
    if (isMultiRepo) {
      return (
        repoBranches
          ?.filter((branch) => repoRequiresCommitOnly(branch))
          .map((branch) => branch.repoId) ?? []
      );
    }
    return repoRequiresCommitOnly(singleRepoSyntheticBranch)
      ? [singleRepoSyntheticBranch?.repoId ?? projectId]
      : [];
  }, [isMultiRepo, repoBranches, singleRepoSyntheticBranch, projectId]);

  const localOnlyMergeCandidates = useMemo<RepoBranchInfo[]>(() => {
    if (isMultiRepo) {
      return (
        repoBranches?.filter((branch) => repoCanMergeLocalBranch(branch)) ?? []
      );
    }
    return repoCanMergeLocalBranch(singleRepoSyntheticBranch) &&
      singleRepoSyntheticBranch
      ? [singleRepoSyntheticBranch]
      : [];
  }, [isMultiRepo, repoBranches, singleRepoSyntheticBranch]);

  const { copied: copiedBranch, copy: copyBranch } = useClipboardCopy();
  const [baseBranchDropdownOpen, setBaseBranchDropdownOpen] = useState(false);
  const baseBranchTriggerRef = useRef<HTMLButtonElement>(null);
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const branchMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const branchChange = useWorktreeBranchChange({
    projectId,
    worktreeId,
    currentBranch: worktreeBranchName,
    baseBranch,
  });
  const branchMenuAnchorRef = useRef<HTMLSpanElement>(null);
  const [branchMenuAnchorX, setBranchMenuAnchorX] = useState(0);
  const branchMenuId = useId();
  const [branchEditValue, setBranchEditValue] = useState<string | null>(null);
  const [branchRenameRemoteConfirm, setBranchRenameRemoteConfirm] = useState<
    string | null
  >(null);

  const [branchEditWidth, setBranchEditWidth] = useState<number | null>(null);
  const pendingBranchRenamesRef = useRef(new Set<string>());
  const [pendingBranchRenames, setPendingBranchRenames] = useState<
    ReadonlySet<string>
  >(new Set());
  const branchRenameKey = worktreeKey(projectId, worktreeId);
  const branchRenamePending = pendingBranchRenames.has(branchRenameKey);
  const branchEditCommittedRef = useRef(false);
  const branchEditInputRef = useRef<HTMLInputElement | null>(null);
  const [branchRenameRefusal, setBranchRenameRefusal] = useState<string | null>(
    null,
  );
  const branchRenameRefusalId = useId();
  const branchRenameRefusalSeqRef = useRef<number | null>(null);
  const branchRenameScopeRef = useRef({});

  const [pendingBaseChange, setPendingBaseChange] = useState<{
    projectId: string;
    worktreeId: string;
    branchName: string;
    resolve: (choice: BaseBranchChangeChoice | null) => void;
  } | null>(null);
  const baseChangeConfirmationVisible =
    useIsWorktreeSurfaceVisible(pendingBaseChange);
  useEffect(() => {
    if (pendingBaseChange && !baseChangeConfirmationVisible) {
      pendingBaseChange.resolve('local-only');
      setPendingBaseChange(null);
    }
  }, [pendingBaseChange, baseChangeConfirmationVisible]);
  const [pendingPrBaseUpdate, setPendingPrBaseUpdate] =
    useState<PendingPrBaseUpdate | null>(null);
  const pendingBaseBranchAlignment = useBaseBranchAlignmentStore(
    (state) => state.pending,
  );
  const requestBaseBranchAlignment = useBaseBranchAlignmentStore(
    (state) => state.requestConfirmation,
  );
  const resolveBaseBranchAlignment = useBaseBranchAlignmentStore(
    (state) => state.resolveConfirmation,
  );
  const baseBranchDriftConfirmationOpen =
    pendingBaseBranchAlignment?.projectId === projectId &&
    pendingBaseBranchAlignment.worktreeId === worktreeId;

  useEffect(() => {
    setPendingPrBaseUpdate(null);
    const pending = useBaseBranchAlignmentStore.getState().pending;
    if (
      pending &&
      (pending.projectId !== projectId || pending.worktreeId !== worktreeId)
    ) {
      useBaseBranchAlignmentStore.getState().resolveConfirmation(false);
    }
    return (): void => {
      const current = useBaseBranchAlignmentStore.getState().pending;
      if (
        current?.projectId === projectId &&
        current.worktreeId === worktreeId
      ) {
        useBaseBranchAlignmentStore.getState().resolveConfirmation(false);
      }
    };
  }, [projectId, worktreeId]);

  useEffect((): void => {
    if (isWorktreeSurfaceVisible(projectId, worktreeId)) return;
    const pending = useBaseBranchAlignmentStore.getState().pending;
    if (pending?.projectId === projectId && pending.worktreeId === worktreeId) {
      useBaseBranchAlignmentStore.getState().resolveConfirmation(false);
    }
  }, [
    activePage,
    projectId,
    selectedProjectId,
    selectedWorktreeId,
    settingsOpen,
    worktreeId,
  ]);

  const visibleBaseBranchDrifts = useMemo(
    () =>
      baseBranchDrifts.filter((drift) =>
        isBaseBranchDriftLive(
          drift,
          pendingPrBaseUpdate,
          projectId,
          worktreeId,
        ),
      ),
    [baseBranchDrifts, pendingPrBaseUpdate, projectId, worktreeId],
  );
  const visibleBaseBranchDriftsRef = useRef(visibleBaseBranchDrifts);
  visibleBaseBranchDriftsRef.current = visibleBaseBranchDrifts;

  const autoAdoptedBaseBranchesRef = useRef<Set<string>>(new Set<string>());
  useEffect((): void => {
    for (const drift of adoptableBaseBranchDrifts) {
      if (
        !isBaseBranchDriftLive(
          drift,
          pendingPrBaseUpdate,
          projectId,
          worktreeId,
        )
      ) {
        continue;
      }
      const token = `${projectId}/${worktreeId}/${drift.repoId}/${drift.prNumber}/${drift.prBaseBranch}`;
      if (autoAdoptedBaseBranchesRef.current.has(token)) continue;
      autoAdoptedBaseBranchesRef.current.add(token);
      void setTrackedBaseBranch(
        projectId,
        worktreeId,
        drift.prBaseBranch,
        isMultiRepo ? drift.repoId : undefined,
      ).catch((error: unknown) => {
        reportClientAppError(error);
        autoAdoptedBaseBranchesRef.current.delete(token);
      });
    }
  }, [
    adoptableBaseBranchDrifts,
    isMultiRepo,
    pendingPrBaseUpdate,
    projectId,
    setTrackedBaseBranch,
    worktreeId,
  ]);

  useEffect((): void => {
    if (!pendingPrBaseUpdate || !prStatus) return;
    if (
      pendingPrBaseUpdate.projectId !== projectId ||
      pendingPrBaseUpdate.worktreeId !== worktreeId
    ) {
      setPendingPrBaseUpdate(null);
      return;
    }
    const refreshedStatus = prStatus.repos
      .map((repo) => repo.status)
      .find((status) => status?.prNumber === pendingPrBaseUpdate.prNumber);
    if (!refreshedStatus) return;
    if (
      (refreshedStatus.state !== 'open' && refreshedStatus.state !== 'draft') ||
      refreshedStatus.baseRefName?.trim() !==
        pendingPrBaseUpdate.previousBaseBranch
    ) {
      setPendingPrBaseUpdate(null);
    }
  }, [pendingPrBaseUpdate, prStatus, projectId, worktreeId]);

  useEffect((): void => {
    if (
      pendingBaseBranchAlignment?.projectId === projectId &&
      pendingBaseBranchAlignment.worktreeId === worktreeId &&
      !areBaseBranchDriftsEqual(
        pendingBaseBranchAlignment.drifts,
        visibleBaseBranchDrifts,
      )
    ) {
      useBaseBranchAlignmentStore.getState().resolveConfirmation(false);
    }
  }, [
    pendingBaseBranchAlignment,
    projectId,
    visibleBaseBranchDrifts,
    worktreeId,
  ]);

  const [pendingPushAction, setPendingPushAction] = useState<
    (() => void) | null
  >(null);

  const [mergeModalCandidates, setMergeModalCandidates] = useState<
    RepoBranchInfo[] | null
  >(null);

  const [prMergeMultiRepo, setPrMergeMultiRepo] = useState<{
    repos: MergePrVerifiedRepo[];
    isChecking: boolean;
    checkFailed: boolean;
  } | null>(null);
  const prMergeCheckRequestRef = useRef(0);
  const prMergeWarningSurfaceMountedRef = useRef(true);

  useEffect(() => {
    prMergeWarningSurfaceMountedRef.current = true;
    return (): void => {
      prMergeWarningSurfaceMountedRef.current = false;
      clearPrMergeWarning(projectId, worktreeId);
    };
  }, [clearPrMergeWarning, projectId, worktreeId]);

  useEffect(() => {
    if (
      !isPrMergeWarningSurfaceVisible(
        projectId,
        worktreeId,
        prMergeWarningSurfaceMountedRef.current,
      )
    ) {
      clearPrMergeWarning(projectId, worktreeId);
    }
  }, [
    activePage,
    clearPrMergeWarning,
    projectId,
    selectedProjectId,
    selectedWorktreeId,
    settingsOpen,
    worktreeId,
  ]);

  const [startingConflictResolution, setStartingConflictResolution] =
    useState(false);
  const [startingTriage, setStartingTriage] = useState(false);
  const [startingCiFix, setStartingCiFix] = useState(false);

  const warnResult = shouldWarnBranchNotRenamed({
    worktreeName,
    worktreeBranchName,
    isMultiRepo: prStatus ? prStatus.repos.length > 1 : false,
    hasBranchBeenPushed,
    repoBranches,
  });
  const warningBranchNames =
    warnResult.unrenamedRepos.length > 0
      ? warnResult.unrenamedRepos.map((repo) => repo.branchName)
      : [worktreeBranchName];

  const expandActivityPanel = useCallback((): void => {
    if (!panelExpanded) {
      setPanelExpanded(true);
      if (viewModeReady) {
        void window.api.savePreferences({ activityPanelExpanded: true });
      }
    }
  }, [panelExpanded, setPanelExpanded, viewModeReady]);

  const checkBranchWarning = useCallback(
    (action: () => void): boolean => {
      if (warnResult.shouldWarn) {
        setPendingPushAction(() => action);
        return true;
      }
      return false;
    },
    [warnResult.shouldWarn],
  );

  const handleWarningContinue = useCallback((): void => {
    const action = pendingPushAction;
    setPendingPushAction(null);
    action?.();
  }, [pendingPushAction]);

  const handleWarningRename = useCallback((): void => {
    setPendingPushAction(null);
    requestBranchRename(projectId, worktreeId);
  }, [requestBranchRename, projectId, worktreeId]);

  const handleWarningClose = useCallback((): void => {
    setPendingPushAction(null);
  }, []);

  const handleOpenBranchInfo = useCallback((): void => {
    requestBranchInfo(projectId, worktreeId);
  }, [requestBranchInfo, projectId, worktreeId]);

  const handleEditBranch = useCallback((): void => {
    requestBranchRename(projectId, worktreeId);
  }, [requestBranchRename, projectId, worktreeId]);

  const [branchPillLockedWidth, setBranchPillLockedWidth] = useState<
    number | null
  >(null);

  const dismissBranchRenameRefusal = useCallback((): void => {
    setBranchRenameRefusal(null);
    const seq = branchRenameRefusalSeqRef.current;
    branchRenameRefusalSeqRef.current = null;
    if (seq !== null)
      useGitHubStore
        .getState()
        .dismissGitActionFailure(projectId, worktreeId, seq);
  }, [projectId, worktreeId]);

  useEffect(() => {
    setBranchEditValue(null);
    setBranchRenameRemoteConfirm(null);
    setBranchRenameRefusal(null);
    return (): void => {
      branchRenameScopeRef.current = {};
      dismissBranchRenameRefusal();
    };
  }, [dismissBranchRenameRefusal]);

  const showBranchRenameRefusal = useCallback(
    (
      reason: string,
      raiseFailure: (failure: InlineFailure) => number | null,
    ): void => {
      branchRenameRefusalSeqRef.current = raiseFailure(inputFailure(reason));
      setBranchRenameRefusal(reason);
      requestAnimationFrame(() => branchEditInputRef.current?.focus());
    },
    [],
  );

  const beginInlineBranchRename = useCallback((): void => {
    setBranchMenuOpen(false);
    branchEditCommittedRef.current = false;
    setBranchRenameRemoteConfirm(null);
    setBranchRenameRefusal(null);
    setBranchEditWidth(branchMenuTriggerRef.current?.offsetWidth ?? null);
    setBranchEditValue(currentBranchRawLabel);
  }, [currentBranchRawLabel]);

  const performBranchRename = useCallback(
    async (trimmed: string): Promise<void> => {
      if (pendingBranchRenamesRef.current.has(branchRenameKey)) return;
      pendingBranchRenamesRef.current.add(branchRenameKey);
      setPendingBranchRenames(new Set(pendingBranchRenamesRef.current));
      setBranchRenameRemoteConfirm(null);
      const scope = branchRenameScopeRef.current;
      const raiseFailure = gitActionFailureRaiser(projectId, worktreeId);
      let keepEditing = false;
      try {
        await window.api.renameBranch({
          projectId,
          worktreeId,
          newBranchName: trimmed,
        });
        useProjectsStore
          .getState()
          .updateBranchName(projectId, worktreeId, trimmed);
        void useProjectsStore.getState().refreshDiffStats();
      } catch (err: unknown) {
        if (branchRenameScopeRef.current !== scope) return;
        const refusal = branchRenameRefusalText(err, trimmed);
        if (refusal !== null) {
          keepEditing = true;
          showBranchRenameRefusal(refusal, raiseFailure);
        } else {
          const appError = toAppError(resolveClientAppError(err));
          if (appError) {
            raiseFailure(
              inlineFailure(appError, "Couldn't rename the branch."),
            );
          }
        }
      } finally {
        pendingBranchRenamesRef.current.delete(branchRenameKey);
        setPendingBranchRenames(new Set(pendingBranchRenamesRef.current));
        if (branchRenameScopeRef.current === scope) {
          if (!keepEditing) setBranchEditValue(null);
        }
      }
    },
    [branchRenameKey, projectId, worktreeId, showBranchRenameRefusal],
  );

  const commitBranchRename = useCallback(
    async (value: string): Promise<void> => {
      if (
        pendingBranchRenamesRef.current.has(branchRenameKey) ||
        branchRenameRemoteConfirm !== null
      )
        return;
      const trimmed = value.trim();
      dismissBranchRenameRefusal();
      if (trimmed === '' || trimmed === currentBranchRawLabel) {
        setBranchEditValue(null);
        return;
      }
      setBranchEditValue(value);
      const problem = branchNameProblem(trimmed);
      if (problem !== null) {
        showBranchRenameRefusal(
          problem,
          gitActionFailureRaiser(projectId, worktreeId),
        );
        return;
      }
      if (hasBranchBeenPushed) {
        setBranchRenameRemoteConfirm(trimmed);
        return;
      }
      await performBranchRename(trimmed);
    },
    [
      branchRenameKey,
      branchRenameRemoteConfirm,
      currentBranchRawLabel,
      dismissBranchRenameRefusal,
      hasBranchBeenPushed,
      performBranchRename,
      projectId,
      showBranchRenameRefusal,
      worktreeId,
    ],
  );

  const handleCopyBranch = useCallback((): void => {
    void copyBranch(currentBranchRawLabel);
  }, [copyBranch, currentBranchRawLabel]);

  const handleBaseBranchClick = useCallback((): void => {
    if (isMultiRepo) return;
    setBaseBranchDropdownOpen((open) => !open);
  }, [isMultiRepo]);

  const handleBaseBranchClose = useCallback((): void => {
    setBaseBranchDropdownOpen(false);
    baseBranchTriggerRef.current?.focus();
  }, []);

  const handleBaseBranchSelect = useCallback(
    (branchName: string): void => {
      handleBaseBranchClose();
      const raiseFailure = gitActionFailureRaiser(projectId, worktreeId);
      void setWorktreeBaseBranch(
        { projectId, worktreeId, baseBranch: branchName },
        {
          confirmUpdatePullRequest: () =>
            new Promise<BaseBranchChangeChoice | null>((resolve) => {
              setPendingBaseChange({
                projectId,
                worktreeId,
                branchName,
                resolve,
              });
            }),
          onBeforePullRequestUpdate: (pendingUpdate) => {
            if (pendingUpdate.previousBaseBranch) {
              setPendingPrBaseUpdate(pendingUpdate);
            }
          },
          onPullRequestUpdateError: () => {
            setPendingPrBaseUpdate(null);
          },
          onLocalOnlyPullRequestMismatch: ({ baseBranch }) => {
            const wsName = useProjectsStore
              .getState()
              .projects.find((p) => p.id === projectId)?.name;
            useGitHubStore
              .getState()
              .addToast(
                `Updated the tracked base branch locally. "${baseBranch}" is not available on the remote, so the PR base branch was left unchanged.`,
                'info',
                undefined,
                {
                  category: 'PR Create',
                  workspaceName: wsName,
                  projectId,
                  worktreeId,
                },
              );
          },
        },
      ).catch((error: unknown) => {
        setPendingPrBaseUpdate(null);
        const appError = toAppError(resolveClientAppError(error));
        if (appError) {
          raiseFailure(
            inlineFailure(appError, "Couldn't update the tracked base branch."),
          );
        }
      });
    },
    [handleBaseBranchClose, projectId, worktreeId],
  );

  const handleConfirmPrBaseUpdate = useCallback((): void => {
    if (!pendingBaseChange) return;
    pendingBaseChange.resolve('update-pr');
    setPendingBaseChange(null);
  }, [pendingBaseChange]);

  const handleDeclinePrBaseUpdate = useCallback((): void => {
    if (!pendingBaseChange) return;
    pendingBaseChange.resolve('local-only');
    setPendingBaseChange(null);
  }, [pendingBaseChange]);

  const handleClosePrBaseUpdate = useCallback((): void => {
    pendingBaseChange?.resolve(null);
    setPendingBaseChange(null);
  }, [pendingBaseChange]);

  const handleOpenBaseBranchAlignment = useCallback((): void => {
    const driftsToApply = [...visibleBaseBranchDrifts];
    void requestBaseBranchAlignment(projectId, worktreeId, driftsToApply).then(
      (confirmed) => {
        if (!confirmed) return;
        if (
          !areBaseBranchDriftsEqual(
            driftsToApply,
            visibleBaseBranchDriftsRef.current,
          )
        ) {
          useGitHubStore
            .getState()
            .addToast(
              'The PR base branch changed. Review the latest drift before aligning.',
              'warning',
            );
          return;
        }
        const raiseFailure = gitActionFailureRaiser(projectId, worktreeId);
        for (const drift of driftsToApply) {
          void setTrackedBaseBranch(
            projectId,
            worktreeId,
            drift.prBaseBranch,
            projectType === 'multi-repo' ? drift.repoId : undefined,
          ).catch((error: unknown) => {
            const appError = toAppError(resolveClientAppError(error));
            if (appError) {
              raiseFailure(
                inlineFailure(
                  appError,
                  "Couldn't update the tracked base branch.",
                ),
              );
            }
          });
        }
      },
    );
  }, [
    visibleBaseBranchDrifts,
    requestBaseBranchAlignment,
    projectId,
    worktreeId,
    setTrackedBaseBranch,
    projectType,
  ]);

  const handleCancelGitAction = useCallback((): void => {
    void useGitHubStore.getState().cancelGitAction(projectId, worktreeId);
  }, [projectId, worktreeId]);

  const handleLocalOnlyCommit = useCallback((): void => {
    if (localOnlyCommitRepoIds.length === 0) return;
    const repoIdsArg = isMultiRepo ? localOnlyCommitRepoIds : undefined;
    void useGitHubStore
      .getState()
      .commitOnly(projectId, worktreeId, repoIdsArg);
  }, [isMultiRepo, localOnlyCommitRepoIds, projectId, worktreeId]);

  const handleLocalOnlyMergeOpen = useCallback((): void => {
    if (localOnlyMergeCandidates.length === 0) {
      useGitHubStore
        .getState()
        .addToast(
          'No local-only repos are ready to merge.',
          'info',
          undefined,
          {
            category: 'Git Merge',
            workspaceName: projectName,
            projectId,
            worktreeId,
          },
        );
      return;
    }
    setMergeModalCandidates(localOnlyMergeCandidates);
  }, [localOnlyMergeCandidates, projectId, projectName, worktreeId]);

  const handleLocalOnlyMergeClose = useCallback((): void => {
    setMergeModalCandidates(null);
  }, []);

  const handleLocalOnlyMergeConfirm = useCallback((): void => {
    if (!mergeModalCandidates) return;
    const repoIdsArg = isMultiRepo
      ? mergeModalCandidates.map((b) => b.repoId)
      : undefined;
    setMergeModalCandidates(null);
    void useGitHubStore
      .getState()
      .mergeLocalBranches(projectId, worktreeId, repoIdsArg);
  }, [isMultiRepo, mergeModalCandidates, projectId, worktreeId]);

  const handleMergePrClick = useCallback((): void => {
    if (prMergeMultiRepo?.isChecking) return;
    void (async (): Promise<void> => {
      if (openPrRepos.length > 1) {
        const requestId = ++prMergeCheckRequestRef.current;
        setPrMergeMultiRepo({
          repos: [],
          isChecking: true,
          checkFailed: false,
        });
        const response = await mergePr(projectId, worktreeId, {
          dryRun: true,
        });
        if (prMergeCheckRequestRef.current !== requestId) return;
        if (response?.cancelled) {
          setPrMergeMultiRepo(null);
          return;
        }
        if (response === null) {
          setPrMergeMultiRepo({
            repos: [],
            isChecking: false,
            checkFailed: true,
          });
        } else {
          setPrMergeMultiRepo({
            repos: response.verifiedRepos,
            isChecking: false,
            checkFailed:
              response.verifiedRepos.length === 0 &&
              response.failedRepos.length > 0,
          });
        }
        return;
      }
      const target = mergeableOpenPrRepos[0] ?? openPrRepos[0];
      const repoIds =
        isMultiRepo && target?.repoId !== undefined
          ? [target.repoId]
          : undefined;
      const response = await mergePr(projectId, worktreeId, {
        repoIds,
        confirmUnresolvedComments: false,
      });
      if (!response) return;
      const pending = response.requiresUnresolvedConfirmation[0];
      if (pending) {
        const warning = {
          projectId,
          worktreeId,
          repoIds,
          prUrl: pending.prUrl,
          unresolvedReviewThreadCount: pending.unresolvedReviewThreadCount,
          repoId: pending.repoId,
          repoName: pending.repoName,
        };

        const addWarningToast = (onActivate: () => void): void => {
          useGitHubStore
            .getState()
            .addToast(
              'This merge needs confirmation because the pull request has unresolved comments. Click to return to the worktree and review it.',
              'warning',
              onActivate,
              {
                category: 'Git Merge',
                workspaceName: projectName,
                projectId,
                worktreeId,
              },
            );
        };

        const refreshWarningFromToast = async (): Promise<void> => {
          const navigation = useNavigationStore.getState();
          navigation.closeSettings();
          navigation.navigate('main');
          useChatStore.getState().selectWorktree(projectId, worktreeId);

          const refreshedResponse = await mergePr(projectId, worktreeId, {
            repoIds,
            confirmUnresolvedComments: false,
            dryRun: true,
          });
          const refreshedPending =
            refreshedResponse?.requiresUnresolvedConfirmation[0];
          if (!refreshedPending) return;

          const refreshedWarning = {
            projectId,
            worktreeId,
            repoIds,
            prUrl: refreshedPending.prUrl,
            unresolvedReviewThreadCount:
              refreshedPending.unresolvedReviewThreadCount,
            repoId: refreshedPending.repoId,
            repoName: refreshedPending.repoName,
          };
          if (!isWorktreeSurfaceVisible(projectId, worktreeId)) {
            return;
          }
          useGitHubStore.getState().openPrMergeWarning(refreshedWarning);
        };

        if (
          isPrMergeWarningSurfaceVisible(
            projectId,
            worktreeId,
            prMergeWarningSurfaceMountedRef.current,
          )
        ) {
          openPrMergeWarning(warning);
          return;
        }

        addWarningToast(() => {
          void refreshWarningFromToast();
        });
      }
    })();
  }, [
    openPrRepos,
    mergeableOpenPrRepos,
    isMultiRepo,
    mergePr,
    openPrMergeWarning,
    projectId,
    projectName,
    prMergeMultiRepo?.isChecking,
    worktreeId,
  ]);

  const handleMergePrWarningConfirm = useCallback((): void => {
    const warning = prMergeWarning;
    if (!warning) return;
    clearPrMergeWarning(warning.projectId, warning.worktreeId);
    void mergePr(warning.projectId, warning.worktreeId, {
      repoIds: warning.repoIds,
      confirmUnresolvedComments: true,
    });
  }, [clearPrMergeWarning, prMergeWarning, mergePr]);

  const handleMergePrWarningClose = useCallback((): void => {
    clearPrMergeWarning(projectId, worktreeId);
  }, [clearPrMergeWarning, projectId, worktreeId]);

  const handleTriageReviewComments = useCallback((): void => {
    if (startingTriage) return;
    const warning = prMergeWarning;
    if (!warning) return;
    setStartingTriage(true);
    const raiseFailure = gitActionFailureRaiser(projectId, worktreeId);
    void window.api.github
      .startPrCommentTriage({
        projectId: warning.projectId,
        worktreeId: warning.worktreeId,
        repoId: isMultiRepo ? warning.repoId : undefined,
        repoName: warning.repoName,
        branchName: worktreeBranchName || undefined,
      })
      .then(() => {
        clearPrMergeWarning(warning.projectId, warning.worktreeId);
      })
      .catch((error: unknown) => {
        const appError = toAppError(resolveClientAppError(error));
        if (appError) {
          raiseFailure(
            inlineFailure(appError, "Couldn't start review comment triage."),
          );
        }
      })
      .finally(() => {
        setStartingTriage(false);
      });
  }, [
    startingTriage,
    prMergeWarning,
    clearPrMergeWarning,
    isMultiRepo,
    projectId,
    worktreeId,
    worktreeBranchName,
  ]);

  const handleMergePrMultiConfirm = useCallback(
    (repoIds: string[]): void => {
      prMergeCheckRequestRef.current += 1;
      setPrMergeMultiRepo(null);
      if (repoIds.length === 0) return;
      void mergePr(projectId, worktreeId, {
        repoIds,
        confirmUnresolvedComments: true,
      });
    },
    [mergePr, projectId, worktreeId],
  );

  const handleMergePrMultiClose = useCallback((): void => {
    prMergeCheckRequestRef.current += 1;
    setPrMergeMultiRepo(null);
  }, []);

  const handleResolveConflictsClick = useCallback((): void => {
    if (startingConflictResolution) return;
    setStartingConflictResolution(true);
    const raiseFailure = gitActionFailureRaiser(projectId, worktreeId);
    const target = conflictingOpenPrRepos[0];
    void window.api.github
      .startMergeConflictResolution({
        projectId,
        worktreeId,
        repoId: isMultiRepo ? target?.repoId : undefined,
        repoName: target?.repoName,
        branchName: worktreeBranchName || undefined,
      })
      .catch((error: unknown) => {
        const appError = toAppError(resolveClientAppError(error));
        if (appError) {
          raiseFailure(
            inlineFailure(
              appError,
              "Couldn't start resolving merge conflicts.",
            ),
          );
        }
      })
      .finally(() => {
        setStartingConflictResolution(false);
      });
  }, [
    startingConflictResolution,
    conflictingOpenPrRepos,
    isMultiRepo,
    projectId,
    worktreeId,
    worktreeBranchName,
  ]);

  const handleFixCiChecksClick = useCallback((): void => {
    if (startingCiFix) return;
    setStartingCiFix(true);
    const raiseFailure = gitActionFailureRaiser(projectId, worktreeId);
    void window.api.github
      .startCiCheckFix({
        projectId,
        worktreeId,
        repoId: isMultiRepo ? ciFailingRepo?.repoId : undefined,
        repoName: ciFailingRepo?.repoName,
        branchName: worktreeBranchName || undefined,
      })
      .catch((error: unknown) => {
        const appError = toAppError(resolveClientAppError(error));
        if (appError) {
          raiseFailure(
            inlineFailure(appError, "Couldn't start fixing CI checks."),
          );
        }
      })
      .finally(() => {
        setStartingCiFix(false);
      });
  }, [
    startingCiFix,
    ciFailingRepo,
    isMultiRepo,
    projectId,
    worktreeId,
    worktreeBranchName,
  ]);

  const headerRepos = useMemo(
    (): readonly PullRequestActionsRepo[] | null =>
      prStatus
        ? prStatus.repos.map((repo) => ({
            repoId: repo.repoId,
            repoName: repo.repoName,
            pr: repo.status
              ? toHeaderPr(repo.status, prMergeRoute(repo))
              : null,
          }))
        : null,
    [prStatus, prMergeRoute],
  );
  const headerWorktree = useMemo(
    (): PullRequestBranchFacts => ({
      repoId: prStatus?.repos[0]?.repoId ?? projectId,
      commitsAhead: hasCommitsAhead,
      hasUncommittedChanges: uncommittedChanges,
      hasUnpushedCommits,
      hasUnpulledCommits,
      hasRemoteTrackingBranch: hasRemoteTracking,
      hasOriginRemote,
      baseBranchExistsLocally,
    }),
    [
      prStatus,
      projectId,
      hasCommitsAhead,
      uncommittedChanges,
      hasUnpushedCommits,
      hasUnpulledCommits,
      hasRemoteTracking,
      hasOriginRemote,
      baseBranchExistsLocally,
    ],
  );
  const headerFacts = useMemo(
    (): PullRequestActionsFacts => ({
      isMultiRepo,
      repos: headerRepos,
      worktree: headerWorktree,
      ...(repoBranches === undefined ? {} : { repoBranches }),
      splitPr: headerSplitPr,
      agentHelpers: DESKTOP_PR_AGENT_HELPERS,
    }),
    [isMultiRepo, headerRepos, headerWorktree, repoBranches, headerSplitPr],
  );
  const headerActivity = useMemo(
    (): PullRequestActionsActivity => ({
      committingAndPushing,
      activeBranchSyncAction: activeBranchSyncAction ?? null,
      commitReviewPending,
      creatingPr,
      mergingLocalBranches,
      mergingPr,
      mergeChecking: prMergeMultiRepo?.isChecking === true,
      refreshing: gitStatsRefreshing,
      mergeRefreshing: mergePrRefreshing,
      cancellationRequested: gitActionCancellationRequested,
      startingCiFix,
      startingConflictResolution,
    }),
    [
      committingAndPushing,
      activeBranchSyncAction,
      commitReviewPending,
      creatingPr,
      mergingLocalBranches,
      mergingPr,
      prMergeMultiRepo?.isChecking,
      gitStatsRefreshing,
      mergePrRefreshing,
      gitActionCancellationRequested,
      startingCiFix,
      startingConflictResolution,
    ],
  );
  const headerPlan = useMemo(
    () => planPullRequestActions(headerFacts, headerActivity),
    [headerFacts, headerActivity],
  );

  const handleHeaderAction = useCallback(
    (request: PullRequestActionRequest): void => {
      switch (request.kind) {
        case 'branch-sync': {
          const store = useGitHubStore.getState();
          const run = (): void => {
            if (request.action === 'push') {
              void store.pushOnly(projectId, worktreeId);
            } else if (request.action === 'pull') {
              void store.pull(projectId, worktreeId);
            } else if (request.action === 'pull-commit-and-push') {
              void store.commitAndPush(projectId, worktreeId, {
                pullFirst: true,
              });
            } else {
              void store.commitAndPush(projectId, worktreeId);
            }
          };
          if (request.action !== 'pull' && checkBranchWarning(run)) return;
          run();
          return;
        }
        case 'create-pr': {
          const repoIds =
            request.repoIds === undefined ? undefined : [...request.repoIds];
          const action = (): void => {
            expandActivityPanel();
            void createPr(projectId, worktreeId, repoIds);
          };
          if (!checkBranchWarning(action)) action();
          return;
        }
        case 'local-commit':
          handleLocalOnlyCommit();
          return;
        case 'local-merge':
          handleLocalOnlyMergeOpen();
          return;
        case 'merge':
          handleMergePrClick();
          return;
        case 'resolve-conflicts':
          handleResolveConflictsClick();
          return;
        case 'fix-ci':
          handleFixCiChecksClick();
          return;
        case 'split-pr':
          openSplitPreflight(projectId, worktreeId);
          return;
        case 'open-pr-details':
          expandActivityPanel();
          return;
      }
    },
    [
      checkBranchWarning,
      createPr,
      expandActivityPanel,
      handleFixCiChecksClick,
      handleLocalOnlyCommit,
      handleLocalOnlyMergeOpen,
      handleMergePrClick,
      handleResolveConflictsClick,
      openSplitPreflight,
      projectId,
      worktreeId,
    ],
  );
  const renderHeaderProgress: PullRequestProgressRenderer = useCallback(
    (
      target: PullRequestProgressTarget,
      trigger: ReactElement<HoverCardTriggerProps>,
      options: Parameters<PullRequestProgressRenderer>[2],
    ): ReactElement => (
      <GitActionProgressTooltip
        projectId={projectId}
        worktreeId={worktreeId}
        action={target}
        {...(options.dataTestId === undefined
          ? {}
          : { dataTestId: options.dataTestId })}
        {...(options.suppressed === undefined
          ? {}
          : { suppressed: options.suppressed })}
      >
        {trigger}
      </GitActionProgressTooltip>
    ),
    [projectId, worktreeId],
  );

  const prMergeModalUiState = useMemo((): AppAdvisorJson | null => {
    if (prMergeWarning !== null) {
      const state: Record<string, AppAdvisorJson> = {
        open: true,
        mode: 'unresolved-warning',
        prUrl: prMergeWarning.prUrl,
        unknownReviewThreadState:
          prMergeWarning.unresolvedReviewThreadCount === undefined,
        submitting: mergingPr,
      };
      if (prMergeWarning.unresolvedReviewThreadCount !== undefined) {
        state.unresolvedReviewThreadCount =
          prMergeWarning.unresolvedReviewThreadCount;
      }
      return state;
    }
    if (prMergeMultiRepo !== null) {
      const repos: AppAdvisorJson[] = prMergeMultiRepo.repos.map((repo) => {
        const state: Record<string, AppAdvisorJson> = {
          repoName: repo.repoName,
          prNumber: repo.prNumber,
          prUrl: repo.prUrl,
          mergeable: repo.mergeable,
          unknownReviewThreadState:
            repo.unresolvedReviewThreadCount === undefined,
        };
        if (repo.repoId) state.repoId = repo.repoId;
        if (repo.blockedReason) state.blockedReason = repo.blockedReason;
        if (repo.unresolvedReviewThreadCount !== undefined) {
          state.unresolvedReviewThreadCount = repo.unresolvedReviewThreadCount;
        }
        return state;
      });
      return {
        open: true,
        mode: 'multi-repo',
        checking: prMergeMultiRepo.isChecking,
        checkFailed: prMergeMultiRepo.checkFailed,
        submitting: mergingPr,
        repoCount: prMergeMultiRepo.repos.length,
        mergeableRepoCount: prMergeMultiRepo.repos.filter(
          (repo) => repo.mergeable,
        ).length,
        blockedRepoCount: prMergeMultiRepo.repos.filter(
          (repo) => repo.blockedReason !== undefined,
        ).length,
        unresolvedRepoCount: prMergeMultiRepo.repos.filter(
          (repo) =>
            repo.unresolvedReviewThreadCount === undefined ||
            repo.unresolvedReviewThreadCount > 0,
        ).length,
        repos,
      };
    }
    return null;
  }, [mergingPr, prMergeMultiRepo, prMergeWarning]);

  useCurrentUiStateReporter('github.prMergeModal', prMergeModalUiState);
  useCurrentUiStateReporter(
    'github.baseBranchAlignmentModal',
    baseBranchDriftConfirmationOpen && pendingBaseBranchAlignment
      ? {
          open: true,
          confirmationId: pendingBaseBranchAlignment.confirmationId,
          projectId,
          worktreeId,
          driftCount: pendingBaseBranchAlignment.drifts.length,
          repositoryNames: pendingBaseBranchAlignment.drifts.map(
            (drift) => drift.repoName,
          ),
        }
      : null,
  );

  const openProjectSettings = (): void => {
    useNavigationStore
      .getState()
      .openWorkspaceSettings({ workspaceId: projectId, worktreeId });
  };

  const branchEditor =
    branchEditValue !== null ? (
      <span
        className={
          renderWorkspace
            ? 'relative flex h-8 min-w-0 items-center px-2.5 text-xs'
            : 'electron-no-drag relative inline-flex max-w-[40cqw]'
        }
      >
        <InlineTextInput
          ref={branchEditInputRef}
          data-testid="pr-status-bar-branch-rename-input"
          aria-invalid={branchRenameRefusal !== null ? true : undefined}
          aria-describedby={
            branchRenameRefusal !== null ? branchRenameRefusalId : undefined
          }
          onDraftChange={(): void => setBranchRenameRefusal(null)}
          grow
          size="inherit"
          className={renderWorkspace ? 'min-w-0 max-w-full' : '-ml-1.5'}
          style={
            !renderWorkspace && branchEditWidth !== null
              ? { minWidth: `${branchEditWidth}px` }
              : undefined
          }
          value={branchEditValue}
          disabled={branchRenamePending}
          readOnly={branchRenameRemoteConfirm !== null}
          autoFocus
          spellCheck={false}
          aria-label="Rename branch"
          onFocus={(e): void => e.currentTarget.select()}
          onCommit={(next): void => {
            branchEditCommittedRef.current = true;
            void commitBranchRename(next);
          }}
          onCancel={(): void => {
            setBranchRenameRemoteConfirm(null);
            setBranchEditValue(null);
            dismissBranchRenameRefusal();
          }}
          onBlur={(): void => {
            if (branchEditCommittedRef.current) {
              branchEditCommittedRef.current = false;
              return;
            }
            if (branchRenameRemoteConfirm === null) {
              setBranchEditValue(null);
              dismissBranchRenameRefusal();
            }
          }}
        />
        {branchRenameRefusal !== null && (
          <span id={branchRenameRefusalId} className="sr-only">
            {branchRenameRefusal}
          </span>
        )}
        {branchRenameRemoteConfirm !== null && (
          <ConfirmDialog
            title="Rename pushed branch?"
            message="This branch has already been pushed to remote. Renaming will only change the local branch name — the old remote branch and any associated PRs will still exist."
            confirmLabel="Rename anyway"
            dataTestId="pr-status-bar-branch-rename-remote-confirm"
            restoreFocusRef={branchMenuTriggerRef}
            onCancel={(): void => {
              setBranchRenameRemoteConfirm(null);
              setBranchEditValue(null);
            }}
            onConfirm={(): void => {
              void performBranchRename(
                branchEditValue?.trim() !== ''
                  ? (branchEditValue?.trim() ?? branchRenameRemoteConfirm)
                  : branchRenameRemoteConfirm,
              );
            }}
          />
        )}
      </span>
    ) : null;
  const branchMenu = (
    <>
      <Menu
        id={branchMenuId}
        open={branchMenuOpen}
        onOpenChange={setBranchMenuOpen}
        anchorRef={renderWorkspace ? branchMenuTriggerRef : branchMenuAnchorRef}
        returnFocusRef={branchMenuTriggerRef}
        placement={
          renderWorkspace
            ? hasMultipleBranches
              ? 'bottom-left'
              : 'bottom-right'
            : 'bottom-center'
        }
        aria-label="Branch actions"
        data-testid="pr-status-bar-branch-menu"
        className="w-max max-w-[calc(100vw-16px)]"
      >
        <ActionMenuRowStyle>
          <MenuItem
            data-testid="branch-menu-rename"
            onClick={
              hasMultipleBranches ? handleEditBranch : beginInlineBranchRename
            }
          >
            <MenuItemIcon>
              <PencilIcon />
            </MenuItemIcon>
            Rename branch
          </MenuItem>
          {isSingleRepoWorkspace && (
            <MenuItem
              data-testid="branch-menu-change"
              onClick={branchChange.openPicker}
            >
              <MenuItemIcon>
                <BranchIcon size="md" />
              </MenuItemIcon>
              Change branch
            </MenuItem>
          )}
          {!hasMultipleBranches && (
            <MenuItem
              data-testid="branch-menu-copy"
              onClick={(event): void => {
                event.preventDefault();
                handleCopyBranch();
              }}
            >
              <MenuItemIcon>
                {copiedBranch ? (
                  <CheckIcon size={16} />
                ) : (
                  <CopyIcon size={16} />
                )}
              </MenuItemIcon>
              <span className="grid">
                <span
                  aria-hidden="true"
                  className="invisible col-start-1 row-start-1 whitespace-nowrap"
                >
                  Copy branch name
                </span>
                <span className="col-start-1 row-start-1 whitespace-nowrap">
                  {copiedBranch ? 'Copied' : 'Copy branch name'}
                </span>
              </span>
            </MenuItem>
          )}
          <MenuItem
            data-testid="branch-menu-info"
            onClick={(): void => {
              setBranchMenuOpen(false);
              handleOpenBranchInfo();
            }}
          >
            <MenuItemIcon>
              <InfoIcon />
            </MenuItemIcon>
            Branch info
          </MenuItem>
        </ActionMenuRowStyle>
      </Menu>
      {branchChange.open && (
        <WorktreeBranchTargetPicker
          workspaceId={projectId}
          currentBranch={worktreeBranchName}
          branchTargets={branchChange.targets}
          onSelect={branchChange.selectTarget}
          open={branchChange.open}
          onOpenChange={branchChange.setOpen}
          anchorRef={branchMenuTriggerRef}
          data-testid="pr-status-bar-change-branch-menu"
        />
      )}
    </>
  );
  const driftWarning = visibleBaseBranchDrifts.length > 0 &&
    !baseBranchDriftConfirmationOpen && (
      <BaseBranchDriftWarning
        drifts={visibleBaseBranchDrifts}
        onAlign={handleOpenBaseBranchAlignment}
      />
    );
  const basePicker = baseBranchDropdownOpen && (
    <BaseBranchDropdownPortal
      anchorRef={baseBranchTriggerRef}
      projectId={projectId}
      worktreeId={worktreeId}
      currentValue={baseBranchDisplay}
      onSelect={handleBaseBranchSelect}
      onClose={handleBaseBranchClose}
    />
  );
  const git = {
    plan: headerPlan,
    activity: headerActivity,
    onAction: handleHeaderAction,
    onCancel: handleCancelGitAction,
    renderProgress: renderHeaderProgress,
    renderMergeQueueStatus,
  };
  const branchTrigger = {
    testId: 'pr-status-bar-branch-menu-trigger',
    buttonProps: {
      ref: branchMenuTriggerRef,
      'aria-haspopup': 'menu',
      'aria-expanded': branchMenuOpen,
      'aria-controls': branchMenuOpen ? branchMenuId : undefined,
    },
    onClick: (): void => setBranchMenuOpen(!branchMenuOpen),
  } satisfies Pick<
    ComponentProps<typeof ActivityCardItem>,
    'testId' | 'buttonProps' | 'onClick'
  >;
  const branchControl = (
    <>
      {branchEditor ??
        (hasMultipleBranches ? (
          <ActivityCardItem
            {...branchTrigger}
            icon={<BranchIcon />}
            label={
              <span className="flex items-center gap-1">
                <span className={`truncate-fade ${POSTHOG_REPLAY_MASK_CLASS}`}>
                  {currentBranchRawLabel}
                </span>
                <ChevronDownIcon size="xs" className="shrink-0 fg-tertiary" />
              </span>
            }
            title={currentBranchRawLabel}
          />
        ) : (
          <WorkingBranch
            branch={currentBranchRawLabel}
            testId="pr-status-bar-branch-copy"
            actions={
              <ActivityCardIconAction {...branchTrigger} label="Branch actions">
                <ChevronDownIcon size="xs" />
              </ActivityCardIconAction>
            }
          />
        ))}
      {branchMenu}
      {basePicker}
    </>
  );
  const controls = (
    <div
      data-testid="pr-status-bar"
      className={`@container/prbar electron-drag min-h-11.5 cursor-default py-2.25 pr-2.25 ${leadingInsetClassName}`}
    >
      <div className="flex min-h-6.5 items-center gap-2 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <div className="group/branch electron-no-drag mr-auto flex min-w-0 items-center gap-1.5 text-s font-normal fg-primary">
            <Tooltip
              label={
                <span className={POSTHOG_REPLAY_MASK_CLASS}>{projectName}</span>
              }
            >
              <Button
                variant="ghost"
                size="compact"
                iconOnly
                data-testid="pr-status-bar-project-button"
                onClick={openProjectSettings}
                aria-label={`${projectName} project settings`}
              >
                <ProjectIcon
                  workspaceId={projectId}
                  kind={projectType ?? 'single-repo'}
                  color={projectColor}
                  temporary={projectTemporary}
                  repoPath={projectRepoPath}
                />
              </Button>
            </Tooltip>

            {branchEditValue !== null ? (
              branchEditor
            ) : (
              <Surface
                as="span"
                variant="branch-control"
                className="group/branchpill relative -ml-1.5 inline-flex min-w-0 items-center"
                onMouseEnter={(e): void =>
                  setBranchPillLockedWidth(e.currentTarget.offsetWidth)
                }
                onMouseLeave={(): void => setBranchPillLockedWidth(null)}
                paneWidth={branchPillLockedWidth ?? undefined}
              >
                <ControlButton
                  ref={branchMenuTriggerRef}
                  type="button"
                  data-testid="pr-status-bar-branch-menu-trigger"
                  onClick={(e): void => {
                    setBranchMenuAnchorX(
                      e.clientX - e.currentTarget.getBoundingClientRect().left,
                    );
                    setBranchMenuOpen((prev) => !prev);
                  }}
                  aria-haspopup="menu"
                  aria-expanded={branchMenuOpen}
                  aria-controls={branchMenuOpen ? branchMenuId : undefined}
                  presentation="bar-picker"
                  appearance={{
                    pill: branchPillLockedWidth === null ? 'rest' : 'revealed',
                  }}
                >
                  <span
                    ref={branchMenuAnchorRef}
                    aria-hidden="true"
                    className="pointer-events-none absolute bottom-0 h-0 w-0"
                    style={{ left: branchMenuAnchorX }}
                  />
                  {hasMultipleBranches && repoBranches ? (
                    <RepoBranchesHoverCard repoBranches={repoBranches}>
                      <span
                        className={`${POSTHOG_REPLAY_MASK_CLASS} ${BRANCH_LABEL}`}
                      >
                        {currentBranchDisplay}
                      </span>
                    </RepoBranchesHoverCard>
                  ) : (
                    <span
                      className={`${POSTHOG_REPLAY_MASK_CLASS} ${BRANCH_LABEL}`}
                      title={currentBranchRawLabel}
                    >
                      {currentBranchDisplay}
                    </span>
                  )}
                </ControlButton>
                {!hasMultipleBranches && branchPillLockedWidth !== null && (
                  <span className="inline-flex shrink-0">
                    <Tooltip
                      label={copiedBranch ? 'Copied' : 'Copy branch name'}
                    >
                      <Button
                        variant="ghost"
                        size="sm"
                        iconOnly
                        iconShape="nested"
                        touchArea="contained"
                        className="electron-no-drag"
                        onClick={handleCopyBranch}
                        data-testid="pr-status-bar-branch-copy"
                        aria-label={
                          copiedBranch ? 'Copied' : 'Copy branch name'
                        }
                      >
                        {copiedBranch ? (
                          <CheckIcon size={16} />
                        ) : (
                          <CopyIcon size={16} />
                        )}
                      </Button>
                    </Tooltip>
                  </span>
                )}
              </Surface>
            )}
            {branchMenu}
            {baseBranchDisplay && (
              <span
                className={BASE_BRANCH_GROUP}
                style={
                  visibleBaseBranchDrifts.length > 0
                    ? { minWidth: '6.375rem' }
                    : undefined
                }
              >
                <span className="-mx-1.75 shrink-0 fg-quaternary">
                  <ChevronRightMediumIcon size={16} />
                </span>

                {isMultiRepo ? (
                  hasMultipleBases && repoBranches ? (
                    <RepoBranchesHoverCard repoBranches={repoBranches}>
                      <span
                        className={`${BRANCH_LABEL} ${BASE_BRANCH_ITEM} cursor-default fg-secondary`}
                      >
                        {baseBranchDisplay}
                      </span>
                    </RepoBranchesHoverCard>
                  ) : (
                    <span
                      className={`${BRANCH_LABEL} ${BASE_BRANCH_ITEM} fg-secondary`}
                      title={baseBranchDisplay ?? undefined}
                    >
                      {baseBranchDisplay}
                    </span>
                  )
                ) : (
                  <HoverCard
                    triggerWrapperClassName={BASE_BRANCH_ITEM}
                    surfaceClassName="w-max max-w-72"
                    surfacePadding="compact"
                    content={
                      <span className="text-xs fg-primary">
                        {baseBranchDisplay}
                      </span>
                    }
                  >
                    <ControlButton
                      ref={baseBranchTriggerRef}
                      type="button"
                      onClick={handleBaseBranchClick}
                      data-testid="pr-status-bar-base-branch"
                      aria-haspopup="dialog"
                      aria-expanded={baseBranchDropdownOpen}
                      presentation="bar-picker"
                      appearance={{ extent: 'fill' }}
                    >
                      <span className={BRANCH_LABEL}>{baseBranchDisplay}</span>
                    </ControlButton>
                  </HoverCard>
                )}
                {driftWarning}
              </span>
            )}
          </div>

          {basePicker}
          <PullRequestActions {...git} />
        </div>
        <div className="flex shrink-0 items-center gap-2 electron-no-drag">
          <ArchivedChatsControl
            scope={{ projectId, worktreeId }}
            primarySurface
            className={HEADER_PRIORITY.archive}
          />
          <PullRequestCreateAction {...git} />
        </div>
      </div>
    </div>
  );
  return (
    <>
      {renderWorkspace
        ? renderWorkspace({
            projectSettings: (
              <ActivityCardShowMore
                testId="pr-status-bar-project-button"
                onClick={openProjectSettings}
              >
                Project settings
              </ActivityCardShowMore>
            ),
            branch: branchInfo.rawLabel,
            branches: branchInfo.hasMultiple ? repoBranches : undefined,
            branchControl,
            baseBranch: baseBranchDisplay
              ? {
                  label:
                    hasMultipleBases && repoBranches ? (
                      <RepoBranchesHoverCard repoBranches={repoBranches}>
                        <span>{baseBranchDisplay}</span>
                      </RepoBranchesHoverCard>
                    ) : (
                      baseBranchDisplay
                    ),
                  accessory: driftWarning,
                  ...(!isMultiRepo
                    ? {
                        triggerRef: baseBranchTriggerRef,
                        expanded: baseBranchDropdownOpen,
                        onClick: handleBaseBranchClick,
                      }
                    : {}),
                }
              : undefined,
            gitActions: <PullRequestActions {...git} section="actions" />,
            pullRequestActions: (
              <PullRequestActions {...git} section="pull-request" />
            ),
          })
        : controls}
      {pendingPushAction !== null && (
        <BranchNotRenamedWarning
          isMultiRepo={prStatus ? prStatus.repos.length > 1 : false}
          branchNames={warningBranchNames}
          unrenamedRepos={warnResult.unrenamedRepos}
          onContinue={handleWarningContinue}
          onRename={handleWarningRename}
          onClose={handleWarningClose}
        />
      )}
      {pendingBaseChange !== null && baseChangeConfirmationVisible && (
        <UpdatePrBaseConfirmation
          newBaseBranch={pendingBaseChange.branchName}
          onConfirm={handleConfirmPrBaseUpdate}
          onDecline={handleDeclinePrBaseUpdate}
          onClose={handleClosePrBaseUpdate}
        />
      )}
      {baseBranchDriftConfirmationOpen &&
        pendingBaseBranchAlignment !== null && (
          <AlignBaseBranchConfirmation
            drifts={pendingBaseBranchAlignment.drifts}
            onConfirm={(): void => resolveBaseBranchAlignment(true)}
            onClose={(): void => resolveBaseBranchAlignment(false)}
          />
        )}
      {mergeModalCandidates !== null && (
        <LocalOnlyMergeConfirmationModal
          candidates={mergeModalCandidates}
          isSubmitting={mergingLocalBranches}
          onConfirm={handleLocalOnlyMergeConfirm}
          onClose={handleLocalOnlyMergeClose}
        />
      )}
      {prMergeWarning !== null && (
        <PrMergeWarningModal
          unresolvedReviewThreadCount={
            prMergeWarning.unresolvedReviewThreadCount
          }
          prUrl={prMergeWarning.prUrl}
          isSubmitting={mergingPr}
          isTriaging={startingTriage}
          onConfirm={handleMergePrWarningConfirm}
          onTriageReviewComments={handleTriageReviewComments}
          onClose={handleMergePrWarningClose}
        />
      )}
      {prMergeMultiRepo !== null && (
        <PrMergeMultiRepoModal
          repos={prMergeMultiRepo.repos}
          isChecking={prMergeMultiRepo.isChecking}
          checkFailed={prMergeMultiRepo.checkFailed}
          isSubmitting={mergingPr}
          onConfirm={handleMergePrMultiConfirm}
          onRetry={handleMergePrClick}
          onClose={handleMergePrMultiClose}
        />
      )}
    </>
  );
});
