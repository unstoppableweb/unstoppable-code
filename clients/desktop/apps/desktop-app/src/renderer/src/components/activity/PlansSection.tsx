import { ControlButton } from '@canopy/ui-shared/components';
import { ActivityPlanCard } from '@canopy/ui-shared/components';
import { implementPlanActionLabel } from '@canopy/ui-shared/lib';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type JSX,
} from 'react';
import type {
  DetectedPlanEntry,
  TrackedPlanData,
} from '@canopy/desktop-shared/types';
import {
  Disclosure,
  HeaderActionButton,
  PlanProvenance,
  PlanReviewStatusBadge,
  PlanStatusNote,
  Skeleton,
} from '@canopy/ui-shared/components';
import type { PipelineData } from '@canopy/execution-engine/types/pipeline';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { PlanReadyPipelineModal } from '@/components/chat/PlanReadyPipelineModal';
import type { PipelinePluginCollectionRunContext } from '@/components/activity/PipelineTriggerModal';
import { PlanActionControls } from '@/components/shared/PlanActionControls';
import {
  SharePlanModal,
  type SharePlanShareRequest,
} from '@/components/shared/SharePlanModal';
import { usePlanShareButtonState } from '@/components/shared/plan-share-access';
import { hasVisiblePlanShare } from '@/components/shared/planShareLabel';
import { useShareAccess } from '@/hooks/useShareAccess';
import { SHARE_PLAN_GATE_CONTEXT } from '@/lib/share-gate-context';
import { useActivityStore } from '@/stores/activityStore';
import { useChatStore } from '@/stores/chatStore';
import { useGitHubStore } from '@/stores/githubStore';
import { openPipelineExecutionFromUi } from '@/lib/panels/open-pipeline-execution';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import { extractIpcErrorMessage } from '@/lib/errors';
import { useTeamOrgShareEntryVisible } from '@/lib/share-targets';
import { buildPlanReadyExecuteOptions } from '@/lib/planReadyPipelineExecuteOptions';
import { openTrackedPlan } from '@/lib/plans/open-tracked-plan';
import { implementTrackedPlan } from '@/lib/plans/plan-follow-up';
import { planCardMarkdownOptions } from '@/lib/plans/paired-plan-markdown';
import { PLAN_DISPATCH_BUSY_MESSAGE } from '@/stores/chat/plan-utils';
import { reconcileExecutedPlan } from '@/lib/plans/reconcile-tracked-plans';
import { revealWorktreeChatPanel } from '@/lib/panels/plan-panel-open';
import {
  planExecuteAvailability,
  usePlanImplementationState,
  beginPlanWorkflowDispatch,
  type PlanStatusNoteTarget,
} from '@/components/plan-explore/usePlanImplementationState';
import {
  useActivitySectionChrome,
  FRAMELESS_HIDDEN_GROUP_MAX_H,
  type CollapsedIconColor,
} from '@/components/shared/panel-section';
import { ActivitySection } from './ActivitySection';
import { PairedActivityUpdateNotice } from './PairedActivityUpdateNotice';
import { usePairedActivityReads } from './usePairedActivityReads';
import { PlanSourceMark } from './PlanSourceMark';
import { useWorkspaceIsReadOnly } from '@/lib/workspace-access';
import { usePanelWorktreeSelection } from '@/lib/panels/panel-worktree-context';
import {
  PlanCardPreview,
  PlanCardRow,
  PlansCardList,
  PlansEmptyMessage,
  SkippedPlansNotice,
} from '@canopy/ui-app/plans';
import {
  ActivityCardNote,
  ActivityCardShowMore,
  useInActivityCard,
  type ActionMenuItem,
} from '@canopy/ui-shared/components';
import {
  ChatIcon,
  EyeIcon,
  EyeOffIcon,
  PipelineIcon,
  PlanModeIcon,
  PlusIcon,
  ShareIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { Button, EmptyStateRow } from '@canopy/ui-shared/components';

const EMPTY_TRACKED_PLANS: TrackedPlanData[] = [];

const EMPTY_DETECTED_PLANS: DetectedPlanEntry[] = [];

interface PlanCardProps {
  plan: TrackedPlanData;
  readOnly?: boolean;
  /** Absent while a paired task's computer serves no plans here. */
  onOpen?: () => void;
  onToggleHidden: () => void;
  onExplore: () => void;
  onChatFollowUp: () => void;
  onPipelineFollowUp: () => void;
  onShare?: () => void;
  shareBusy: boolean;
  onOpenExecution: (executionId: string) => void;
}

function PlanCard({
  plan,
  readOnly = false,
  onOpen,
  onToggleHidden,
  onExplore,
  onChatFollowUp,
  onPipelineFollowUp,
  onShare,
  shareBusy,
  onOpenExecution,
}: PlanCardProps): JSX.Element {
  const shareEntryVisible = useTeamOrgShareEntryVisible(
    hasVisiblePlanShare(plan),
  );
  const shareState = usePlanShareButtonState(plan.share);
  const implementation = usePlanImplementationState(plan);
  const navigationExecution = usePipelineRunsStore((state) =>
    state.summaries.find(
      (summary) => summary.id === implementation.navigationExecutionId,
    ),
  );
  const openTarget = implementation.openTarget;
  // Open already reaches the selected run, like an outcome note's link.
  const executionHasOutcomeLink =
    (openTarget?.kind === 'run' &&
      openTarget.executionId === navigationExecution?.id) ||
    implementation.notes.some(
      (note) =>
        note.text &&
        note.target.kind === 'run' &&
        note.target.executionId === navigationExecution?.id,
    );
  const openNoteTarget = (target: PlanStatusNoteTarget): void => {
    if (target.kind === 'run') {
      onOpenExecution(target.executionId);
    } else {
      revealWorktreeChatPanel(
        { projectId: plan.projectId, worktreeId: plan.worktreeId },
        target.chatId,
      );
    }
  };

  const titleId = useId();
  const paired = isPairedComputerId(plan.projectId);

  return (
    <ActivityPlanCard
      key={plan.id}
      data-testid={`activity-plan-row-${plan.id}`}
      onClick={onOpen}
    >
      {/* The native button gives the card a keyboard target. Pointer events
          reach the card from its content, including the imported path title. */}
      {onOpen ? (
        <ControlButton
          presentation="card-open"
          appearance={{ passThrough: true }}
          aria-labelledby={titleId}
        />
      ) : null}
      {!readOnly && (
        <div className="absolute right-2 top-2 opacity-0 transition-opacity focus-within:opacity-100 group-hover/plan:opacity-100">
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            data-testid={`activity-plan-toggle-hidden-${plan.id}`}
            onClick={(event): void => {
              event.stopPropagation();
              onToggleHidden();
            }}
            aria-label={plan.hidden ? 'Show plan' : 'Hide plan'}
          >
            {plan.hidden ? <EyeIcon /> : <EyeOffIcon />}
          </Button>
        </div>
      )}

      <div className="flex items-start gap-2 pr-6">
        <PlanSourceMark source={plan.source} className="mt-0.5 shrink-0" />
        <PlanCardPreview
          title={plan.title}
          content={plan.content}
          titleId={titleId}
          className="min-w-0 flex-1"
          // A plan from another computer keeps its title as text, so none of
          // it reaches an attribute (CAN-7777). Its excerpt is Markdown, as a
          // local card's is, loading nothing it names (CAN-9209).
          titleAsText={paired}
          bodyOptions={planCardMarkdownOptions(plan.projectId)}
        />
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs fg-secondary">
        <span className="shrink-0">Rev {plan.latestRevisionNumber}</span>
        <PlanReviewStatusBadge
          className="shrink-0"
          status={implementation.status}
          data-testid={`activity-plan-status-${plan.id}`}
        />
        {/* The run link already sits beside the status, so only outcome
            and chat notes are added here. */}
        {!readOnly &&
          implementation.notes
            .filter((note) => note.text || note.target.kind === 'chat')
            .map((note) => (
              <PlanStatusNote
                key={`${note.target.kind}-${note.target.kind === 'run' ? note.target.executionId : note.target.chatId}-${note.text ?? ''}`}
                text={note.text}
                data-testid={`activity-plan-status-note-${plan.id}`}
                link={{
                  label: note.linkLabel,
                  onSelect: (): void => openNoteTarget(note.target),
                  'data-testid': `activity-plan-status-note-${note.target.kind}-${plan.id}`,
                }}
              />
            ))}
        <PlanProvenance
          source={plan.source}
          sourceFilePath={plan.sourceFilePath}
        />
        {!readOnly && navigationExecution && !executionHasOutcomeLink ? (
          // A link inside the meta line, like the status notes beside it.
          <Button
            variant="link"
            data-testid={`activity-plan-execution-${plan.id}`}
            onClick={(event): void => {
              event.stopPropagation();
              onOpenExecution(navigationExecution.id);
            }}
            className="min-w-0 max-w-full"
          >
            <span className="inline-flex min-w-0 max-w-full items-center gap-1">
              <PipelineIcon size="sm" className="shrink-0" />
              <span className="truncate">
                {navigationExecution.pipeline_name}
              </span>
            </span>
          </Button>
        ) : null}
      </div>

      {!readOnly && !plan.hidden && (
        <div
          className="flex items-center justify-end"
          onClick={(event): void => event.stopPropagation()}
        >
          <PlanActionControls
            dataTestIdPrefix={`activity-plan-${plan.id}`}
            planContent={plan.content}
            {...planExecuteAvailability(plan, implementation)}
            executeEmphasis={implementation.status.executeEmphasis}
            primaryAction={implementation.status.primaryAction}
            openVenue={openTarget?.kind === 'run' ? 'pipeline' : 'chat'}
            onOpen={
              openTarget ? (): void => openNoteTarget(openTarget) : undefined
            }
            onExplore={onExplore}
            implementLabel={implementPlanActionLabel(plan.latestRevisionNumber)}
            onImplement={onChatFollowUp}
            onPipeline={onPipelineFollowUp}
            onShare={shareEntryVisible ? onShare : undefined}
            shareBusy={shareBusy}
            shareState={shareState}
          />
        </div>
      )}
    </ActivityPlanCard>
  );
}

/**
 * One plan in the Activity card: its status glyph and title. A click opens
 * the plan; Hide, Implement, Workflow and Share are on its right-click menu.
 */
function TrackedPlanCardRow({
  plan,
  readOnly,
  onOpen,
  onToggleHidden,
  onChatFollowUp,
  onPipelineFollowUp,
  onShare,
}: Pick<
  PlanCardProps,
  | 'plan'
  | 'onOpen'
  | 'onToggleHidden'
  | 'onChatFollowUp'
  | 'onPipelineFollowUp'
  | 'onShare'
> & { readonly readOnly: boolean }): JSX.Element {
  const shareEntryVisible = useTeamOrgShareEntryVisible(
    hasVisiblePlanShare(plan),
  );
  const implementation = usePlanImplementationState(plan);
  const { executeDisabled } = planExecuteAvailability(plan, implementation);
  const items: ActionMenuItem[] = readOnly
    ? []
    : [
        ...(plan.hidden
          ? []
          : [
              {
                key: 'implement',
                label: 'Implement',
                icon: <ChatIcon />,
                disabled: executeDisabled,
                testId: `activity-plan-${plan.id}-implement`,
                onSelect: onChatFollowUp,
              },
              {
                key: 'workflow',
                label: 'Run workflow',
                icon: <PipelineIcon />,
                disabled: executeDisabled,
                testId: `activity-plan-${plan.id}-pipeline`,
                onSelect: onPipelineFollowUp,
              },
              ...(shareEntryVisible && onShare !== undefined
                ? [
                    {
                      key: 'share',
                      label: 'Share',
                      icon: <ShareIcon />,
                      testId: `activity-plan-${plan.id}-share`,
                      onSelect: onShare,
                    },
                  ]
                : []),
            ]),
        {
          key: 'hide',
          label: plan.hidden ? 'Show plan' : 'Hide plan',
          icon: plan.hidden ? <EyeIcon /> : <EyeOffIcon />,
          separatorBefore: !plan.hidden,
          testId: `activity-plan-toggle-hidden-${plan.id}`,
          onSelect: onToggleHidden,
        },
      ];
  // A plan from another computer keeps its title as text, so none of it
  // reaches an attribute (CAN-7777).
  return (
    <PlanCardRow
      title={plan.title}
      status={implementation.status.kind}
      menuItems={items}
      titleAttribute={!isPairedComputerId(plan.projectId)}
      testId={`activity-plan-row-${plan.id}`}
      menuTestId={`activity-plan-menu-${plan.id}`}
      {...(onOpen === undefined ? {} : { onOpen })}
    />
  );
}

/**
 * Reads a paired task's plans from its computer once that computer serves
 * them, and again on reconnect (CAN-7777); a local task's load elsewhere.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function usePairedPlansLoad(
  projectId: string,
  worktreeId: string,
): void {
  const reads = usePairedActivityReads(projectId);
  const loadTrackedPlans = useActivityStore((state) => state.loadTrackedPlans);
  useEffect(() => {
    if (reads === 'served') void loadTrackedPlans(projectId, worktreeId);
  }, [reads, projectId, worktreeId, loadTrackedPlans]);
}

/**
 * A paired task's plans with no read landed yet (CAN-7777): `unread` while
 * that computer is offline or after its read failed, `reading` while its
 * first read is out, and null once one has landed or for a local task.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function usePairedPlansRead(scope?: {
  projectId: string;
  worktreeId: string;
}): 'unread' | 'reading' | null {
  const key = scope ? `${scope.projectId}/${scope.worktreeId}` : '';
  const reads = usePairedActivityReads(scope?.projectId ?? '');
  return useActivityStore((state) => {
    if (key === '' || state.trackedPlanInventoryLoaded[key] === true)
      return null;
    if (reads === 'offline') return 'unread';
    if (reads !== 'served') return null;
    return state.trackedPlanReadFailed[key] === true ? 'unread' : 'reading';
  });
}

// eslint-disable-next-line react-refresh/only-export-components
export function usePlansHeaderChrome(scope?: {
  projectId: string;
  worktreeId: string;
}): {
  subtitle: string;
  collapsedIconColor: CollapsedIconColor;
} {
  const storedWorktree = useChatStore((state) => state.selectedWorktree);
  const readOnly = useWorkspaceIsReadOnly();
  const panelWorktree = usePanelWorktreeSelection();
  const selectedWorktree =
    scope ?? (readOnly && panelWorktree ? panelWorktree : storedWorktree);
  const key = selectedWorktree
    ? `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
    : '';
  const plans = useActivityStore((state) =>
    key
      ? (state.trackedPlans[key] ?? EMPTY_TRACKED_PLANS)
      : EMPTY_TRACKED_PLANS,
  );
  // An older paired computer serves no plans yet (CAN-7777).
  const reads = usePairedActivityReads(selectedWorktree?.projectId ?? '');
  const pairedRead = usePairedPlansRead(selectedWorktree ?? undefined);
  if (!selectedWorktree) {
    return { subtitle: 'No worktree selected', collapsedIconColor: 'muted' };
  }
  if (reads === 'update')
    return { subtitle: 'Update needed', collapsedIconColor: 'muted' };
  // A paired task's plans it couldn't read aren't an empty list.
  if (plans.length === 0 && pairedRead === 'unread')
    return { subtitle: 'Not read yet', collapsedIconColor: 'muted' };
  if (plans.length === 0 && pairedRead === 'reading')
    return { subtitle: 'Reading…', collapsedIconColor: 'muted' };
  if (plans.length === 0) {
    return { subtitle: 'No tracked plans yet', collapsedIconColor: 'muted' };
  }
  const visibleCount = plans.filter((plan) => !plan.hidden).length;
  const hiddenCount = plans.length - visibleCount;
  return {
    subtitle:
      hiddenCount > 0
        ? `${visibleCount} tracked · ${hiddenCount} hidden`
        : `${visibleCount} tracked`,
    collapsedIconColor: 'blue',
  };
}

export function PlansSection({
  projectId,
  worktreeId,
}: {
  readonly projectId?: string;
  readonly worktreeId?: string;
} = {}): JSX.Element {
  // A read-only scope is not the chat store's selected worktree, so it reads
  // the panel's owning scope instead.
  const workspaceReadOnly = useWorkspaceIsReadOnly();
  const panelWorktree = usePanelWorktreeSelection();
  const storedWorktree = useChatStore((state) => state.selectedWorktree);
  // A card names its task; a paired task's isn't the selected worktree.
  const cardScope = useMemo(
    () =>
      projectId && worktreeId && isPairedComputerId(projectId)
        ? { projectId, worktreeId }
        : null,
    [projectId, worktreeId],
  );
  const selectedWorktree =
    cardScope ??
    (workspaceReadOnly && panelWorktree ? panelWorktree : storedWorktree);
  // A paired task's plans are read-only here, read from its computer
  // (CAN-7777): no import, hide, share, follow-up or open.
  const reads = usePairedActivityReads(selectedWorktree?.projectId ?? '');
  const readOnly = workspaceReadOnly || reads !== 'local';
  const headerChrome = usePlansHeaderChrome(selectedWorktree ?? undefined);
  const markTrackedPlanExecuted = useChatStore(
    (state) => state.markTrackedPlanExecuted,
  );
  const key = selectedWorktree
    ? `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
    : '';
  const plans = useActivityStore((state) =>
    key
      ? (state.trackedPlans[key] ?? EMPTY_TRACKED_PLANS)
      : EMPTY_TRACKED_PLANS,
  );
  const skippedPlans = useActivityStore((state) =>
    key ? (state.trackedPlanSkipped[key] ?? 0) : 0,
  );
  const loadTrackedPlans = useActivityStore((state) => state.loadTrackedPlans);
  const togglePlanHidden = useActivityStore((state) => state.togglePlanHidden);
  const shareTrackedPlan = useActivityStore((state) => state.shareTrackedPlan);
  const unshareTrackedPlan = useActivityStore(
    (state) => state.unshareTrackedPlan,
  );
  const addToast = useGitHubStore((state) => state.addToast);
  const openImportModal = useActivityStore((state) => state.openImportModal);
  const loadDetectedPlans = useActivityStore(
    (state) => state.loadDetectedPlans,
  );
  const pendingSuggestionCount = useActivityStore(
    (state) =>
      (key
        ? (state.detectedPlans[key] ?? EMPTY_DETECTED_PLANS)
        : EMPTY_DETECTED_PLANS
      ).filter((entry) => entry.status === 'detected').length,
  );
  const [pipelinePlan, setPipelinePlan] = useState<TrackedPlanData | null>(
    null,
  );
  const [pipelineRunning, setPipelineRunning] = useState(false);
  const [pipelineRunError, setPipelineRunError] = useState<string | null>(null);
  const [hiddenExpanded, setHiddenExpanded] = useState(false);
  const [sharePlan, setSharePlan] = useState<TrackedPlanData | null>(null);
  const [sharingPlanId, setSharingPlanId] = useState<string | null>(null);
  const { requestShare, shareGateModal } = useShareAccess();
  const chrome = useActivitySectionChrome();
  const inCard = useInActivityCard();
  const frameless = chrome === 'frameless';
  const sectionClassName = frameless ? 'flex min-h-0 flex-1 flex-col' : '';
  // In body-only chrome the shared section wrapper carries the container
  // testid (via the adapter's dataTestId override); emitting it here too
  // would duplicate the id.
  const sectionTestId =
    chrome === 'body-only' ? undefined : 'activity-plans-section';

  const visiblePlans = useMemo(() => plans.filter((p) => !p.hidden), [plans]);
  const hiddenPlans = useMemo(
    () => plans.filter((p) => p.hidden === true),
    [plans],
  );

  useEffect(() => {
    if (!selectedWorktree || reads === 'update' || reads === 'offline') {
      return;
    }

    void loadTrackedPlans(
      selectedWorktree.projectId,
      selectedWorktree.worktreeId,
    );
  }, [loadTrackedPlans, reads, selectedWorktree]);

  // Plan files agents wrote in chats, for the empty state's suggestion chip.
  // A worktree with plans never shows the chip, so the read waits until the
  // tracked inventory confirms it has none. Results are stored per worktree,
  // so a late reply for a previous worktree cannot replace this one's.
  const trackedPlansLoaded = useActivityStore(
    (state) => key !== '' && state.trackedPlanInventoryLoaded[key] === true,
  );
  const isEmpty = trackedPlansLoaded && plans.length === 0;
  const pairedRead = usePairedPlansRead(selectedWorktree ?? undefined);
  useEffect(() => {
    if (!selectedWorktree || readOnly || !isEmpty) {
      return;
    }
    void loadDetectedPlans(
      selectedWorktree.projectId,
      selectedWorktree.worktreeId,
    ).catch((): void => undefined);
  }, [isEmpty, loadDetectedPlans, readOnly, selectedWorktree]);

  // The list lives in the plan's worktree surface, so its Plan panel opens
  // there, beside that worktree's active chat, without navigating.
  const handleOpenPlan = useCallback((plan: TrackedPlanData): void => {
    void openTrackedPlan(
      {
        projectId: plan.projectId,
        worktreeId: plan.worktreeId,
        planId: plan.id,
      },
      { navigate: false },
    );
  }, []);

  // Implement in the plan's own worktree chat, never the selected worktree's.
  const handleChatFollowUp = useCallback(
    async (plan: TrackedPlanData): Promise<void> => {
      try {
        await implementTrackedPlan(plan);
      } catch (error: unknown) {
        addToast(
          error instanceof Error
            ? error.message
            : 'Failed to start chat follow-up',
          'error',
          undefined,
          {
            category: 'Chat',
            projectId: plan.projectId,
            worktreeId: plan.worktreeId,
            caught: error,
          },
        );
      }
    },
    [addToast],
  );

  const handlePipelineFollowUp = useCallback((plan: TrackedPlanData): void => {
    setPipelinePlan(plan);
    setPipelineRunError(null);
  }, []);

  // A shared plan opens its access view, like a first share opens the form;
  // nothing is pushed until the dialog's own actions ask (CAN-5904).
  const handleShare = useCallback((plan: TrackedPlanData): void => {
    setSharePlan(plan);
  }, []);

  const handleShareSubmit = useCallback(
    async (request: SharePlanShareRequest): Promise<TrackedPlanData | null> => {
      if (!sharePlan) {
        return null;
      }
      const target = sharePlan;
      setSharingPlanId(target.id);
      try {
        return await shareTrackedPlan(
          target.projectId,
          target.worktreeId,
          target.id,
          request,
        );
      } finally {
        setSharingPlanId(null);
      }
    },
    [shareTrackedPlan, sharePlan],
  );

  // Leaves `sharingPlanId` alone: the dialog locks itself while it stops,
  // and closes the moment the stop lands.
  const handleUnshare =
    useCallback(async (): Promise<TrackedPlanData | null> => {
      if (!sharePlan) {
        return null;
      }
      return unshareTrackedPlan(
        sharePlan.projectId,
        sharePlan.worktreeId,
        sharePlan.id,
      );
    }, [sharePlan, unshareTrackedPlan]);
  // The dialog follows the store's copy, so a retry, a stop, or another
  // window's change reaches it while it is open.
  const liveSharePlan = sharePlan
    ? (plans.find((plan) => plan.id === sharePlan.id) ?? sharePlan)
    : null;

  const handlePipelineRun = useCallback(
    async (
      _pipelineId: string,
      pipeline: PipelineData,
      inputs: Record<string, string> | undefined,
      selectedRepoId: string | undefined,
      pluginCollectionContext: PipelinePluginCollectionRunContext,
    ): Promise<void> => {
      if (!selectedWorktree || !pipelinePlan) {
        setPipelineRunError('Missing worktree or plan context');
        return;
      }

      const release = beginPlanWorkflowDispatch(pipelinePlan);
      if (!release) {
        setPipelineRunError(PLAN_DISPATCH_BUSY_MESSAGE);
        return;
      }

      setPipelineRunning(true);
      setPipelineRunError(null);

      try {
        const cwd = await window.api.getWorktreePath({
          projectId: selectedWorktree.projectId,
          worktreeId: selectedWorktree.worktreeId,
          repoId: selectedRepoId,
        });
        const result = await window.pipelines.execute(
          pipeline.content,
          buildPlanReadyExecuteOptions({
            cwd,
            pipeline,
            projectId: selectedWorktree.projectId,
            worktreeId: selectedWorktree.worktreeId,
            planId: pipelinePlan.id,
            planContent: pipelinePlan.content,
            inputs,
            pluginCollectionContext,
          }),
        );

        if (!result.success) {
          setPipelineRunError(result.error ?? 'Workflow execution failed');
          return;
        }

        markTrackedPlanExecuted({
          projectId: selectedWorktree.projectId,
          worktreeId: selectedWorktree.worktreeId,
          planId: pipelinePlan.id,
        });
        // Implicit plan approval is performed authoritatively in the main
        // process (`startPipelineExecutionFromMain`) for every `plan_ready`
        // run, so the renderer no longer emits a duplicate approval. The
        // refetch below pulls the already-approved state back from main.
        await reconcileExecutedPlan(selectedWorktree, pipelinePlan.id);
        setPipelinePlan(null);
      } catch (error: unknown) {
        setPipelineRunError(extractIpcErrorMessage(error));
      } finally {
        release();
        setPipelineRunning(false);
      }
    },
    [markTrackedPlanExecuted, pipelinePlan, selectedWorktree],
  );

  // A plan's run opens in its own panel; the plan's worktree is the owner
  // hint the opener checks against the run.
  const handleOpenExecution = useCallback(
    (executionId: string): void => {
      void openPipelineExecutionFromUi({
        executionId,
        ...(selectedWorktree
          ? {
              owner: {
                projectId: selectedWorktree.projectId,
                worktreeId: selectedWorktree.worktreeId,
              },
            }
          : {}),
      });
    },
    [selectedWorktree],
  );

  const importAction =
    selectedWorktree && !readOnly ? (
      <HeaderActionButton
        iconOnly
        data-testid="activity-plans-import"
        onClick={(event): void => {
          event.stopPropagation();
          openImportModal({
            projectId: selectedWorktree.projectId,
            worktreeId: selectedWorktree.worktreeId,
          });
        }}
        aria-label="Import plan"
      >
        <PlusIcon size={16} />
      </HeaderActionButton>
    ) : undefined;

  // Both dialogs portal themselves through DialogModal.
  const dialogs = (
    <>
      {pipelinePlan && (
        <PlanReadyPipelineModal
          projectId={selectedWorktree?.projectId}
          worktreeId={selectedWorktree?.worktreeId}
          onClose={(): void => {
            if (pipelineRunning) {
              return;
            }
            setPipelinePlan(null);
            setPipelineRunError(null);
          }}
          onRun={handlePipelineRun}
          isRunning={pipelineRunning}
          runError={pipelineRunError}
        />
      )}

      {liveSharePlan && (
        <SharePlanModal
          planId={liveSharePlan.id}
          planTitle={liveSharePlan.title}
          existingShare={liveSharePlan.share}
          onClose={(): void => {
            if (sharingPlanId) {
              return;
            }
            setSharePlan(null);
          }}
          onShare={handleShareSubmit}
          onUnshare={handleUnshare}
        />
      )}

      {shareGateModal}
    </>
  );

  if (inCard && selectedWorktree) {
    const canOpen = reads === 'local' || reads === 'served';
    const renderRow = (plan: TrackedPlanData): JSX.Element => (
      <TrackedPlanCardRow
        key={plan.id}
        plan={plan}
        readOnly={readOnly}
        {...(canOpen ? { onOpen: (): void => handleOpenPlan(plan) } : {})}
        onToggleHidden={(): void => void togglePlanHidden(plan)}
        onChatFollowUp={(): void => void handleChatFollowUp(plan)}
        onPipelineFollowUp={(): void => handlePipelineFollowUp(plan)}
        onShare={(): void =>
          requestShare(SHARE_PLAN_GATE_CONTEXT, () => handleShare(plan))
        }
      />
    );
    return (
      <>
        <SkippedPlansNotice count={skippedPlans} />
        {reads === 'update' ? (
          <PairedActivityUpdateNotice projectId={selectedWorktree.projectId} />
        ) : null}
        {plans.length > 0 ? (
          <PlansCardList
            shownPlans={visiblePlans}
            hiddenPlans={hiddenPlans}
            renderRow={renderRow}
            testId="plans-primary-list"
          />
        ) : reads === 'update' ? null : (
          <div data-testid="activity-plans-empty">
            <ActivityCardNote>
              {pairedRead === 'unread'
                ? "Its plans show here once they're read from that computer."
                : pairedRead === 'reading'
                  ? 'Reading its plans from that computer…'
                  : 'No tracked plans yet.'}
            </ActivityCardNote>
            {!readOnly && pendingSuggestionCount > 0 ? (
              <ActivityCardShowMore
                testId="activity-plans-suggestions-chip"
                onClick={(): void =>
                  openImportModal({
                    projectId: selectedWorktree.projectId,
                    worktreeId: selectedWorktree.worktreeId,
                  })
                }
              >
                {pendingSuggestionCount} found in chats
              </ActivityCardShowMore>
            ) : null}
          </div>
        )}
        {dialogs}
      </>
    );
  }

  if (!selectedWorktree) {
    return (
      <div data-testid={sectionTestId} className={sectionClassName}>
        <ActivitySection
          icon={<PlanModeIcon />}
          title="Plans"
          subtitle={headerChrome.subtitle}
          collapsedIconColor={headerChrome.collapsedIconColor}
          headerAction={importAction}
          hasExpandableContent={plans.length > 0}
          actionOnlyLabel="Import"
        />
      </div>
    );
  }

  if (plans.length === 0) {
    return (
      <>
        <div data-testid={sectionTestId} className={sectionClassName}>
          <ActivitySection
            icon={<PlanModeIcon />}
            title="Plans"
            subtitle={headerChrome.subtitle}
            collapsedIconColor={headerChrome.collapsedIconColor}
            headerAction={importAction}
            // Read-only scopes have no import card, so their explanation
            // renders as the section body instead.
            hasExpandableContent={readOnly}
            actionOnlyCard
            actionOnlyLabel="Import plan"
            showBodyWithActionCard
          >
            <div
              data-testid="activity-plans-empty"
              className="flex flex-col text-xs fg-secondary gap-2"
            >
              <SkippedPlansNotice count={skippedPlans} />
              {reads === 'update' ? (
                <PairedActivityUpdateNotice
                  projectId={selectedWorktree.projectId}
                />
              ) : pairedRead === 'unread' ? (
                <EmptyStateRow title="Its plans show here once they're read from that computer." />
              ) : pairedRead === 'reading' ? (
                // Its first read is out: a measured plan card, not text.
                <Skeleton
                  loading
                  label="Reading its plans from that computer"
                  testId="activity-plans-reading"
                >
                  <PlanCardPreview
                    title="Plan"
                    content="A plan's first lines"
                  />
                </Skeleton>
              ) : (
                <PlansEmptyMessage canImport={!readOnly} />
              )}
              {!readOnly && pendingSuggestionCount > 0 && (
                <Button
                  className="self-start"
                  size="compact"
                  data-testid="activity-plans-suggestions-chip"
                  onClick={(event): void => {
                    event.stopPropagation();
                    openImportModal({
                      projectId: selectedWorktree.projectId,
                      worktreeId: selectedWorktree.worktreeId,
                    });
                  }}
                >
                  {pendingSuggestionCount} found in chats
                </Button>
              )}
            </div>
          </ActivitySection>
        </div>
      </>
    );
  }

  return (
    <>
      <div data-testid={sectionTestId} className={sectionClassName}>
        <ActivitySection
          icon={<PlanModeIcon />}
          title="Plans"
          subtitle={headerChrome.subtitle}
          collapsedIconColor={headerChrome.collapsedIconColor}
          headerAction={importAction}
          hasExpandableContent
          actionOnlyLabel="Import"
          framelessBody={frameless ? 'flex' : undefined}
        >
          <div
            className={
              frameless
                ? 'flex min-h-0 flex-1 flex-col gap-2'
                : 'flex flex-col gap-3'
            }
          >
            <SkippedPlansNotice count={skippedPlans} />
            {/* Plans it listed before it went back to an older version. */}
            {reads === 'update' && (
              <PairedActivityUpdateNotice
                projectId={selectedWorktree.projectId}
              />
            )}
            <div
              data-testid="plans-primary-list"
              className={
                frameless
                  ? 'flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto [&>*]:shrink-0'
                  : 'flex max-h-76 flex-col gap-2 overflow-y-auto [&>*]:shrink-0'
              }
            >
              {visiblePlans.map((plan) => (
                <PlanCard
                  key={plan.id}
                  plan={plan}
                  readOnly={readOnly}
                  onOpen={
                    reads === 'local' || reads === 'served'
                      ? (): void => handleOpenPlan(plan)
                      : undefined
                  }
                  onToggleHidden={(): void => void togglePlanHidden(plan)}
                  onExplore={(): void => handleOpenPlan(plan)}
                  onChatFollowUp={(): void => void handleChatFollowUp(plan)}
                  onPipelineFollowUp={(): void => handlePipelineFollowUp(plan)}
                  onShare={(): void =>
                    requestShare(SHARE_PLAN_GATE_CONTEXT, () =>
                      handleShare(plan),
                    )
                  }
                  shareBusy={sharingPlanId === plan.id}
                  onOpenExecution={handleOpenExecution}
                />
              ))}
            </div>

            {hiddenPlans.length > 0 && (
              <div className={frameless ? 'shrink-0' : ''}>
                <Disclosure
                  open={hiddenExpanded}
                  onOpenChange={setHiddenExpanded}
                  leadingIcon={<EyeOffIcon />}
                  label={`${hiddenPlans.length} hidden`}
                  dataTestId="activity-plans-hidden"
                  toggleTestId="activity-plans-hidden-toggle"
                >
                  <div
                    className={
                      frameless
                        ? `${FRAMELESS_HIDDEN_GROUP_MAX_H} flex flex-col gap-2 overflow-y-auto [&>*]:shrink-0`
                        : 'flex max-h-76 flex-col gap-2 overflow-y-auto [&>*]:shrink-0'
                    }
                  >
                    {hiddenPlans.map((plan) => (
                      <PlanCard
                        key={plan.id}
                        plan={plan}
                        readOnly={readOnly}
                        onOpen={
                          reads === 'local' || reads === 'served'
                            ? (): void => handleOpenPlan(plan)
                            : undefined
                        }
                        onToggleHidden={(): void => void togglePlanHidden(plan)}
                        onExplore={(): void => handleOpenPlan(plan)}
                        onChatFollowUp={(): void =>
                          void handleChatFollowUp(plan)
                        }
                        onPipelineFollowUp={(): void =>
                          handlePipelineFollowUp(plan)
                        }
                        onShare={(): void =>
                          requestShare(SHARE_PLAN_GATE_CONTEXT, () =>
                            handleShare(plan),
                          )
                        }
                        shareBusy={sharingPlanId === plan.id}
                        onOpenExecution={handleOpenExecution}
                      />
                    ))}
                  </div>
                </Disclosure>
              </div>
            )}
          </div>
        </ActivitySection>
      </div>

      {dialogs}
    </>
  );
}
