import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type JSX,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/shallow';
import type { CoreCoworkTask } from '@canopy/app-state/core-cowork';
import { cloudCoworkStore } from '@/cloud-chats/cloud-cowork-store';
import { retryCloudTask } from '@/cloud-chats/useCloudCoworkSidebar';
import { markCloudTaskShown } from '@/cloud-chats/task-creation-timing';
import { requestDeletedTaskDiscard } from '@/cloud-chats/cloud-task-deletion';
import { webCoreLocalId } from '@/lib/chat-authority';
import {
  createWithEqualityFn,
  useStoreWithEqualityFn,
} from 'zustand/traditional';
import {
  isWorktreeDone,
  type WorktreeRowOverrides,
  type WorktreeRowSlotContext,
} from '@canopy/ui-app';
import {
  ChatPreviewPopover,
  RunBadgePopover,
  type ChatPreviewRow,
  type RunBadgeRow,
} from '@canopy/ui-shared/components';
import { CHAT_UNIT_LABEL_PLURAL } from '@canopy/protocol';
import { PLAN_EXPLORE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import type { WorktreeUiStatus } from '@/lib/worktree-status';
import {
  getScheduledMessagesForWorktree,
  hasScheduledMessagesForWorktree,
} from '@/lib/worktreeSessionPromptAutomations';
import { useActivityStore } from '@/stores/activityStore';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  DesktopBotCreatorMark,
  useDesktopBotCreatorMarkShown,
} from '@/components/bots/DesktopBotCreatorMark';
import { useBotHeldRow } from '@canopy/ui-app/bots';
import { useWorktreeHasWaitingDecision } from '@/components/bots/useBotDecisionEntryPoints';
import { useAppAdvisorWatchersStore } from '@/stores/appAdvisorWatchersStore';
import { useAutomationsStore } from '@/stores/automationsStore';
import { chatStoreRenderView, useChatStore } from '@/stores/chatStore';
import { useChatSidebarStore } from '@/stores/chatSidebarStore';
import { useCodeGraphBuildStore } from '@/stores/codeGraphBuildStore';
import { useHooksStore, type HookRunState } from '@/stores/hooksStore';
import { sameRunListApartFromOutput } from '@/lib/run-output-equality';
import {
  isScriptRunActive,
  useScriptsStore,
  type ScriptRunState,
} from '@/stores/scriptsStore';
import {
  buildIdleWatcherChatRows,
  hasIdleWatcherChat,
} from '../worktree/idle-watcher-chats';
import { resolvePipelineStatus } from '../worktree/resolvePipelineStatus';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { worktreeRecencyMs } from '@/lib/sidebar-ordering';
import {
  buildChatPreviewRows,
  buildHookRunBadgeRows,
  buildScheduledMessagePreviewRows,
  buildScriptRunBadgeRows,
  buildToolApprovalPreviewRows,
} from '../worktree/worktreeRowPreviewRows';
import {
  deriveWorktreeSplitRowStatus,
  useWorktreeSplitRowFacts,
} from '../worktree/worktreeSplitRowStatus';
import { deriveDesktopPrBadgeStatus } from '../worktree/worktreePrBadge';
import {
  WorktreePrCreatingIndicator,
  WorktreePrMergingIndicator,
} from '../worktree/WorktreePrProgressIndicators';
import type { WorktreePrStatus } from '@canopy/desktop-shared/types/github';
import {
  shouldShowWorktreeMergedState,
  useGitHubStore,
} from '@/stores/githubStore';

export interface DesktopWorktreeRowLiveKeys {
  readonly statusByKey: ReadonlyMap<string, WorktreeUiStatus>;
  readonly streaming: ReadonlySet<string>;
  readonly awaitingApproval: ReadonlySet<string>;
  readonly pendingQuestion: ReadonlySet<string>;
  readonly toolApproval: ReadonlySet<string>;
  readonly unread: ReadonlySet<string>;
  readonly pipelineRunning: ReadonlySet<string>;
  readonly pipelineUnseen: ReadonlySet<string>;
  readonly pipelineUnseenFailed: ReadonlySet<string>;
  readonly pipelinePaused: ReadonlySet<string>;
  readonly backgroundTasks: ReadonlyMap<string, number>;
}

interface DesktopRowLiveKeysState {
  readonly keys: DesktopWorktreeRowLiveKeys | null;
}

export const useDesktopRowLiveKeysStore =
  createWithEqualityFn<DesktopRowLiveKeysState>(() => ({ keys: null }));

export function setDesktopRowLiveKeys(keys: DesktopWorktreeRowLiveKeys): void {
  useDesktopRowLiveKeysStore.setState({ keys });
}

export function resetDesktopRowLiveKeys(): void {
  useDesktopRowLiveKeysStore.setState({ keys: null });
}

export type DesktopRowAttention = Required<
  Pick<
    WorktreeRowOverrides,
    | 'uiStatus'
    | 'isStreaming'
    | 'backgroundTasks'
    | 'awaitingApproval'
    | 'hasPendingQuestion'
    | 'hasPendingToolApproval'
    | 'hasUnread'
  >
> &
  Pick<WorktreeRowOverrides, 'runtimeState' | 'pipelineStatus'>;

export function deriveDesktopRowAttention(
  keys: DesktopWorktreeRowLiveKeys,
  key: string,
  hasUnreadPlanChat: boolean,
  snapshotDone: boolean,
  snapshotPipelineStatus?: WorktreeRowOverrides['pipelineStatus'],
): DesktopRowAttention | null {
  const liveUiStatus = keys.statusByKey.get(key);
  if (liveUiStatus === undefined) return null;
  const uiStatus = snapshotDone ? 'done' : liveUiStatus;
  const livePipelineStatus = resolvePipelineStatus({
    worktreeKey: key,
    pipelineRunningWorktreeKeys: keys.pipelineRunning,
    pipelineUnseenWorktreeKeys: keys.pipelineUnseen,
    pipelineUnseenFailedWorktreeKeys: keys.pipelineUnseenFailed,
    pipelinePausedWorktreeKeys: keys.pipelinePaused,
  });
  let pipelineStatus = livePipelineStatus;
  if (snapshotPipelineStatus === 'running') {
    pipelineStatus = 'running';
  } else if (
    snapshotPipelineStatus === 'paused' &&
    livePipelineStatus !== 'running' &&
    livePipelineStatus !== 'unseen-failure'
  ) {
    pipelineStatus = 'paused';
  }
  return {
    uiStatus,
    runtimeState: uiStatus === 'done' ? 'done' : undefined,
    isStreaming: keys.streaming.has(key),
    backgroundTasks: keys.backgroundTasks.get(key) ?? 0,
    awaitingApproval: keys.awaitingApproval.has(key),
    hasPendingQuestion: keys.pendingQuestion.has(key),
    hasPendingToolApproval: keys.toolApproval.has(key),
    hasUnread: keys.unread.has(key) || hasUnreadPlanChat,
    ...(pipelineStatus !== undefined ? { pipelineStatus } : {}),
  };
}

export function desktopRowAttentionEqual(
  a: DesktopRowAttention | null,
  b: DesktopRowAttention | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.uiStatus === b.uiStatus &&
    a.runtimeState === b.runtimeState &&
    a.isStreaming === b.isStreaming &&
    a.backgroundTasks === b.backgroundTasks &&
    a.awaitingApproval === b.awaitingApproval &&
    a.hasPendingQuestion === b.hasPendingQuestion &&
    a.hasPendingToolApproval === b.hasPendingToolApproval &&
    a.hasUnread === b.hasUnread &&
    a.pipelineStatus === b.pipelineStatus
  );
}

export function deriveDesktopRowPr(
  prStatus: WorktreePrStatus | null | undefined,
  isMultiRepo: boolean,
  isDone: boolean,
): Pick<WorktreeRowOverrides, 'lastKnownPrStatus' | 'doneLabel'> {
  if (prStatus === undefined) return {};
  return {
    lastKnownPrStatus: deriveDesktopPrBadgeStatus(prStatus, isMultiRepo),
    doneLabel: shouldShowWorktreeMergedState(
      isDone ? 'done' : 'active',
      prStatus,
    )
      ? 'PR merged'
      : 'Done',
  };
}

export const MULTIPLE_BRANCHES_LABEL = 'Multiple branches';

export function divergentRepoBranchLabel(
  repoBranches: readonly { readonly branch: string }[] | undefined,
): string | undefined {
  if (!repoBranches || repoBranches.length === 0) return undefined;
  return new Set(repoBranches.map((repo) => repo.branch)).size > 1
    ? MULTIPLE_BRANCHES_LABEL
    : undefined;
}

interface HoverAnchor {
  readonly anchorRect: DOMRect | null;
  readonly onMouseEnter: (event: MouseEvent<HTMLSpanElement>) => void;
  readonly onFocus: (event: FocusEvent<HTMLSpanElement>) => void;
  readonly onHide: () => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLSpanElement>) => void;
}

interface HoverPreview extends HoverAnchor {
  readonly rows: ChatPreviewRow[];
}

const EMPTY_PREVIEW_ROWS: ChatPreviewRow[] = [];
const EMPTY_SCRIPT_RUNS: ScriptRunState[] = [];
const EMPTY_HOOK_RUNS: HookRunState[] = [];

function useHoverAnchor(onOpen?: () => void): HoverAnchor {
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const show = useCallback(
    (element: HTMLElement): void => {
      onOpen?.();
      setAnchorRect(element.getBoundingClientRect());
    },
    [onOpen],
  );
  const onHide = useCallback((): void => setAnchorRect(null), []);
  const onMouseEnter = useCallback(
    (event: MouseEvent<HTMLSpanElement>): void => show(event.currentTarget),
    [show],
  );
  const onFocus = useCallback(
    (event: FocusEvent<HTMLSpanElement>): void => show(event.currentTarget),
    [show],
  );
  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLSpanElement>): void => {
      if (event.key !== 'Escape') return;
      setAnchorRect(null);
      event.currentTarget.blur();
    },
    [],
  );
  return useMemo(
    () => ({ anchorRect, onMouseEnter, onFocus, onHide, onKeyDown }),
    [anchorRect, onMouseEnter, onFocus, onHide, onKeyDown],
  );
}

function sameChatPreviewRow(a: ChatPreviewRow, b: ChatPreviewRow): boolean {
  const aEntries: Array<[string, unknown]> = Object.entries(a);
  const bValues = new Map<string, unknown>(Object.entries(b));
  return (
    aEntries.length === bValues.size &&
    aEntries.every(
      ([key, value]) => bValues.has(key) && Object.is(value, bValues.get(key)),
    )
  );
}

function sameChatPreviewRows(
  a: readonly ChatPreviewRow[],
  b: readonly ChatPreviewRow[],
): boolean {
  return (
    a.length === b.length &&
    a.every((row, index) => {
      const other = b[index];
      return other !== undefined && sameChatPreviewRow(row, other);
    })
  );
}

function useHoverPreview(
  buildRows: () => ChatPreviewRow[],
  subscribe?: (listener: () => void) => () => void,
): HoverPreview {
  const [rows, setRows] = useState<ChatPreviewRow[]>(EMPTY_PREVIEW_ROWS);
  const snapshotRows = useCallback(
    (): void => setRows(buildRows()),
    [buildRows],
  );
  const anchor = useHoverAnchor(snapshotRows);
  const open = anchor.anchorRect !== null;
  useEffect(() => {
    if (!open || !subscribe) return undefined;
    const refresh = (): void => {
      const next = buildRows();
      setRows((current) =>
        sameChatPreviewRows(current, next) ? current : next,
      );
    };
    refresh();
    return subscribe(refresh);
  }, [open, subscribe, buildRows]);
  return useMemo(() => ({ ...anchor, rows }), [anchor, rows]);
}

function chatPreviewPopover(
  preview: HoverPreview,
  visible: boolean,
  heading: string,
): JSX.Element | undefined {
  return preview.anchorRect && visible ? (
    <ChatPreviewPopover
      anchorRect={preview.anchorRect}
      rows={preview.rows}
      heading={heading}
    />
  ) : undefined;
}

export function useDesktopWorktreeRowOverrides(
  context: WorktreeRowSlotContext,
): WorktreeRowOverrides | undefined {
  const overrides = useLocalWorktreeRowOverrides(context);
  const creation = useCloudTaskCreationOverrides(
    context.workspace.localId,
    context.worktree.localId,
  );
  const creator = useBotCreatorOverrides(context);
  const { displayName } = context.worktree;
  const hasWaitingDecision = useWorktreeHasWaitingDecision({
    projectId: context.workspace.localId,
    worktreeId: context.worktree.localId,
    names: displayName === undefined ? [] : [displayName],
  });
  return useMemo(
    () =>
      creation === undefined && creator === undefined && !hasWaitingDecision
        ? overrides
        : {
            ...overrides,
            ...creation,
            ...creator,
            ...(hasWaitingDecision ? { hasWaitingDecision } : {}),
          },
    [overrides, creation, creator, hasWaitingDecision],
  );
}

function useBotCreatorOverrides(
  context: WorktreeRowSlotContext,
): WorktreeRowOverrides | undefined {
  const projectId = context.workspace.localId;
  const worktreeId = context.worktree.localId;
  const held = useBotHeldRow(projectId, worktreeId);
  const botId = useProjectsStore((state) => {
    const project = state.projects.find((item) => item.id === projectId);
    if (!project || project.type === 'cowork') return undefined;
    return project.worktrees.find((worktree) => worktree.uuid === worktreeId)
      ?.createdBy?.botId;
  });
  const markShown = useDesktopBotCreatorMarkShown(botId);
  const pinnedSurface = context.pinnedSurface;
  return useMemo(
    (): WorktreeRowOverrides | undefined =>
      botId === undefined || !markShown
        ? held
          ? { held }
          : undefined
        : {
            ...(held ? { held } : {}),
            creatorSlot: (
              <DesktopBotCreatorMark
                botId={botId}
                projectId={projectId}
                taskId={worktreeId}
                {...(pinnedSurface === undefined
                  ? {}
                  : { testIdSuffix: pinnedSurface })}
              />
            ),
          },
    [botId, markShown, held, projectId, worktreeId, pinnedSurface],
  );
}

function useCloudTaskCreationOverrides(
  projectId: string,
  worktreeId: string,
): WorktreeRowOverrides | undefined {
  const workspaceId = webCoreLocalId(projectId);
  const taskId = webCoreLocalId(worktreeId);
  const task = (
    state: ReturnType<typeof cloudCoworkStore.getState>,
  ): CoreCoworkTask | undefined =>
    workspaceId === null || taskId === null
      ? undefined
      : state.tasksByProject[`web-core:${workspaceId}`]?.find(
          (each) => each.worktreeId === taskId,
        );
  const creation = useStore(cloudCoworkStore, (state) => task(state)?.creation);
  const deleted = useStore(
    cloudCoworkStore,
    (state) => task(state)?.deleted === true,
  );
  const reason = useStore(
    cloudCoworkStore,
    (state) => task(state)?.creationError,
  );
  useEffect(() => {
    if (creation !== undefined && taskId !== null)
      markCloudTaskShown(taskId, 'rowShown');
  }, [creation, taskId]);
  return useMemo((): WorktreeRowOverrides | undefined => {
    if (deleted)
      return {
        creationFailure: {
          reason: 'Deleted',
          onDiscard: (): void => {
            requestDeletedTaskDiscard({ projectId, worktreeId });
          },
        },
      };
    if (creation === 'pending') return { setupPhase: 'creating' };
    if (creation !== 'failed') return undefined;
    return {
      creationFailure: {
        reason: reason ?? 'This task was not created.',
        onRetry: (): void => {
          retryCloudTask(projectId, worktreeId);
        },
      },
    };
  }, [creation, deleted, reason, projectId, worktreeId]);
}

function useLocalWorktreeRowOverrides(
  context: WorktreeRowSlotContext,
): WorktreeRowOverrides | undefined {
  const projectId = context.workspace.localId;
  const worktreeId = context.worktree.localId;
  const key = `${projectId}/${worktreeId}`;

  const trackedPlanIds = useActivityStore(
    useShallow((state) =>
      (state.trackedPlans[key] ?? []).map((plan) => plan.id),
    ),
  );
  const hasUnreadPlanChat = useChatSidebarStore((state) =>
    trackedPlanIds.some((planId) => {
      const planChat =
        state.worktrees[`${PLAN_EXPLORE_CHAT_PROJECT_ID}/${planId}`];
      return planChat
        ? planChat.tabs.some((tab) => tab.unread === true)
        : false;
    }),
  );
  const splitFacts = useWorktreeSplitRowFacts(projectId, worktreeId);

  const snapshotDone = isWorktreeDone(context.worktree);
  const snapshotPipelineStatus = context.worktree.pipelineStatus;
  const attention = useDesktopRowLiveKeysStore(
    (state) =>
      state.keys
        ? deriveDesktopRowAttention(
            state.keys,
            key,
            hasUnreadPlanChat,
            snapshotDone,
            snapshotPipelineStatus,
          )
        : null,
    desktopRowAttentionEqual,
  );

  const worktreeWatchers = useAppAdvisorWatchersStore(
    useShallow((state) =>
      state.watchers.filter(
        (watcher) =>
          watcher.destination.projectId === projectId &&
          watcher.destination.worktreeId === worktreeId &&
          watcher.status === 'active',
      ),
    ),
  );
  const hasIdleWatcherChats = useChatSidebarStore((state) =>
    hasIdleWatcherChat({
      projectId,
      worktreeId,
      tabs: state.worktrees[key]?.tabs,
      watchers: worktreeWatchers,
    }),
  );
  const hasScheduledMessages = useAutomationsStore((state) =>
    hasScheduledMessagesForWorktree(state.activities, projectId, worktreeId),
  );
  const activeScriptRuns = useStoreWithEqualityFn(
    useScriptsStore,
    (state): ScriptRunState[] => {
      const runs = state.runs[key];
      if (!runs) return EMPTY_SCRIPT_RUNS;
      const active = Object.values(runs).filter((run) =>
        isScriptRunActive(run.status),
      );
      return active.length > 0 ? active : EMPTY_SCRIPT_RUNS;
    },
    sameRunListApartFromOutput,
  );
  const activeHookRuns = useStoreWithEqualityFn(
    useHooksStore,
    (state): HookRunState[] => {
      const runs = state.runs[key];
      if (!runs) return EMPTY_HOOK_RUNS;
      const active = Object.values(runs).filter(
        (run) => run.status === 'running',
      );
      return active.length > 0 ? active : EMPTY_HOOK_RUNS;
    },
    sameRunListApartFromOutput,
  );
  const pr = useGitHubStore(
    useShallow((state) => ({
      status:
        state.prStatuses[key] === null &&
        !state.livePrStatusWorktreeKeys.has(key)
          ? undefined
          : state.prStatuses[key],
      creating: state.creatingPr.has(key),
      merging: state.mergingPr.has(key),
    })),
  );
  const isMultiRepo = context.workspace.type === 'multi-repo';
  const diffStats = useProjectsStore((state) => state.diffStats[key]);
  const divergentBranch = useProjectsStore((state) =>
    isMultiRepo ? divergentRepoBranchLabel(state.repoBranches[key]) : undefined,
  );
  const customLabel = useProjectsStore((state) => {
    const project = state.projects.find((item) => item.id === projectId);
    if (!project || project.type === 'cowork') return undefined;
    return project.worktrees
      .find((worktree) => worktree.uuid === worktreeId)
      ?.label?.trim();
  });
  const recencyMs = useProjectsStore((state) => {
    const project = state.projects.find((item) => item.id === projectId);
    if (!project || project.type === 'cowork') return undefined;
    const worktree = project.worktrees.find((item) => item.uuid === worktreeId);
    return worktree ? worktreeRecencyMs(worktree) : undefined;
  });
  const testIdSuffix = context.pinnedSurface ? `-${context.pinnedSurface}` : '';
  const isBuildingCodeGraph = useCodeGraphBuildStore(
    (state) => state.building[key] === true,
  );

  const buildApprovalRows = useCallback(
    (): ChatPreviewRow[] => buildChatPreviewRows(key, 'approval'),
    [key],
  );
  const buildUnreadRows = useCallback(
    (): ChatPreviewRow[] => buildChatPreviewRows(key, 'unread'),
    [key],
  );
  const buildToolApprovalRows = useCallback(
    (): ChatPreviewRow[] =>
      buildToolApprovalPreviewRows(key, projectId, worktreeId),
    [key, projectId, worktreeId],
  );
  const buildWatcherRows = useCallback(
    (): ChatPreviewRow[] =>
      buildIdleWatcherChatRows({
        projectId,
        worktreeId,
        tabs: useChatStore.getState().worktreeChats[key]?.tabs,
        watchers: useAppAdvisorWatchersStore.getState().watchers,
      }),
    [key, projectId, worktreeId],
  );
  const buildScheduledRows = useCallback(
    (): ChatPreviewRow[] =>
      buildScheduledMessagePreviewRows({
        wtKey: key,
        messages: getScheduledMessagesForWorktree({
          activities: useAutomationsStore.getState().activities,
          workspaceId: projectId,
          worktreeId,
        }),
      }),
    [key, projectId, worktreeId],
  );
  const approvalPreview = useHoverPreview(buildApprovalRows);
  const unreadPreview = useHoverPreview(buildUnreadRows);
  const toolApprovalPreview = useHoverPreview(
    buildToolApprovalRows,
    chatStoreRenderView.subscribe,
  );
  const watcherPreview = useHoverPreview(buildWatcherRows);
  const scheduledPreview = useHoverPreview(buildScheduledRows);
  const scriptAnchor = useHoverAnchor();
  const hookAnchor = useHoverAnchor();
  const scriptRows = useMemo(
    (): RunBadgeRow[] => buildScriptRunBadgeRows(activeScriptRuns),
    [activeScriptRuns],
  );
  const hookRows = useMemo(
    (): RunBadgeRow[] => buildHookRunBadgeRows(activeHookRuns),
    [activeHookRuns],
  );
  const statusModel = useLabsExperimentEnabled('sidebar')
    ? 'focused'
    : 'classic';

  return useMemo((): WorktreeRowOverrides | undefined => {
    if (!attention) {
      return statusModel === 'focused'
        ? {
            statusModel,
            ...(recencyMs !== undefined ? { lastActivityAt: recencyMs } : {}),
          }
        : undefined;
    }
    const split = deriveWorktreeSplitRowStatus(splitFacts);
    const hasRunningScript = activeScriptRuns.length > 0;
    const hasRunningHook = activeHookRuns.length > 0;
    return {
      ...attention,
      statusModel,
      ...(statusModel === 'focused' && recencyMs !== undefined
        ? { lastActivityAt: recencyMs }
        : {}),
      ...deriveDesktopRowPr(
        pr.status,
        isMultiRepo,
        attention.runtimeState === 'done',
      ),
      ...(diffStats
        ? {
            diffStats: {
              insertions: diffStats.insertions,
              deletions: diffStats.deletions,
            },
          }
        : {}),
      ...(divergentBranch
        ? {
            branchName: divergentBranch,
            ...(customLabel ? {} : { branchLabel: divergentBranch }),
          }
        : {}),
      isCreatingPr: pr.creating,
      prCreatingSlot: pr.creating ? (
        <WorktreePrCreatingIndicator
          projectId={projectId}
          worktreeId={worktreeId}
          testId={`worktree-row-pr-creating${testIdSuffix}`}
        />
      ) : undefined,
      prMergingSlot: pr.merging ? (
        <WorktreePrMergingIndicator
          projectId={projectId}
          worktreeId={worktreeId}
          testId={`worktree-row-pr-merging${testIdSuffix}`}
        />
      ) : undefined,
      ...(split.splitStatus !== undefined
        ? {
            splitStatus: split.splitStatus,
            splitStatusMessage: split.splitStatusMessage,
          }
        : {}),
      hasIdleWatcherChats,
      hasScheduledMessages,
      scriptStatus: hasRunningScript ? 'running' : undefined,
      hookStatus: hasRunningHook ? 'running' : undefined,
      graphBuildStatus: isBuildingCodeGraph ? 'building' : undefined,
      approvalPopoverSlot: chatPreviewPopover(
        approvalPreview,
        attention.awaitingApproval,
        'Review plan',
      ),
      onApprovalIconMouseEnter: approvalPreview.onMouseEnter,
      onApprovalIconMouseLeave: approvalPreview.onHide,
      onApprovalIconFocus: approvalPreview.onFocus,
      onApprovalIconBlur: approvalPreview.onHide,
      onApprovalIconKeyDown: approvalPreview.onKeyDown,
      unreadPopoverSlot: chatPreviewPopover(
        unreadPreview,
        attention.hasUnread,
        `Unread ${CHAT_UNIT_LABEL_PLURAL}`,
      ),
      onUnreadIconMouseEnter: unreadPreview.onMouseEnter,
      onUnreadIconMouseLeave: unreadPreview.onHide,
      onUnreadIconFocus: unreadPreview.onFocus,
      onUnreadIconBlur: unreadPreview.onHide,
      onUnreadIconKeyDown: unreadPreview.onKeyDown,
      toolApprovalPopoverSlot: chatPreviewPopover(
        toolApprovalPreview,
        attention.hasPendingToolApproval,
        'Approval needed',
      ),
      onToolApprovalIconMouseEnter: toolApprovalPreview.onMouseEnter,
      onToolApprovalIconMouseLeave: toolApprovalPreview.onHide,
      onToolApprovalIconFocus: toolApprovalPreview.onFocus,
      onToolApprovalIconBlur: toolApprovalPreview.onHide,
      onToolApprovalIconKeyDown: toolApprovalPreview.onKeyDown,
      watcherPopoverSlot: chatPreviewPopover(
        watcherPreview,
        hasIdleWatcherChats,
        `${CHAT_UNIT_LABEL_PLURAL} with Watchers`,
      ),
      onWatcherIconMouseEnter: watcherPreview.onMouseEnter,
      onWatcherIconMouseLeave: watcherPreview.onHide,
      onWatcherIconFocus: watcherPreview.onFocus,
      onWatcherIconBlur: watcherPreview.onHide,
      onWatcherIconKeyDown: watcherPreview.onKeyDown,
      scheduledMessagesPopoverSlot: chatPreviewPopover(
        scheduledPreview,
        hasScheduledMessages,
        'Scheduled messages',
      ),
      onScheduledMessagesIconMouseEnter: scheduledPreview.onMouseEnter,
      onScheduledMessagesIconMouseLeave: scheduledPreview.onHide,
      onScheduledMessagesIconFocus: scheduledPreview.onFocus,
      onScheduledMessagesIconBlur: scheduledPreview.onHide,
      onScheduledMessagesIconKeyDown: scheduledPreview.onKeyDown,
      scriptPopoverSlot:
        scriptAnchor.anchorRect && hasRunningScript ? (
          <RunBadgePopover
            anchorRect={scriptAnchor.anchorRect}
            rows={scriptRows}
            heading="Scripts running"
            emptyText="No script details"
          />
        ) : undefined,
      onScriptIconMouseEnter: scriptAnchor.onMouseEnter,
      onScriptIconMouseLeave: scriptAnchor.onHide,
      onScriptIconFocus: scriptAnchor.onFocus,
      onScriptIconBlur: scriptAnchor.onHide,
      onScriptIconKeyDown: scriptAnchor.onKeyDown,
      hookPopoverSlot:
        hookAnchor.anchorRect && hasRunningHook ? (
          <RunBadgePopover
            anchorRect={hookAnchor.anchorRect}
            rows={hookRows}
            heading="Hooks running"
            emptyText="No hook details"
          />
        ) : undefined,
      onHookIconMouseEnter: hookAnchor.onMouseEnter,
      onHookIconMouseLeave: hookAnchor.onHide,
      onHookIconFocus: hookAnchor.onFocus,
      onHookIconBlur: hookAnchor.onHide,
      onHookIconKeyDown: hookAnchor.onKeyDown,
    };
  }, [
    attention,
    statusModel,
    recencyMs,
    projectId,
    worktreeId,
    pr,
    isMultiRepo,
    diffStats,
    divergentBranch,
    customLabel,
    testIdSuffix,
    splitFacts,
    hasIdleWatcherChats,
    hasScheduledMessages,
    activeScriptRuns,
    activeHookRuns,
    isBuildingCodeGraph,
    approvalPreview,
    unreadPreview,
    toolApprovalPreview,
    watcherPreview,
    scheduledPreview,
    scriptAnchor,
    hookAnchor,
    scriptRows,
    hookRows,
  ]);
}
