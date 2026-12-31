import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type JSX,
  type SetStateAction,
} from 'react';
import type { TrackedPlanData } from '@canopy/desktop-shared/types';
import type { PipelineData } from '@canopy/execution-engine/types/pipeline';
import type { PipelinePluginCollectionRunContext } from '@/components/activity/PipelineTriggerModal';
import type { PlanReadyPipelineModalOnRun } from '@/components/chat/PlanReadyPipelineModal';
import type { SharePlanShareRequest } from '@/components/shared/SharePlanModal';
import { hasVisiblePlanShare } from '@/components/shared/planShareLabel';
import { useShareAccess } from '@/hooks/useShareAccess';
import { useTeamOrgShareEntryVisible } from '@/lib/share-targets';
import { extractIpcErrorMessage } from '@/lib/errors';
import { buildPlanReadyExecuteOptions } from '@/lib/planReadyPipelineExecuteOptions';
import { implementTrackedPlan } from '@/lib/plans/plan-follow-up';
import { PLAN_DISPATCH_BUSY_MESSAGE } from '@/stores/chat/plan-utils';
import {
  beginPlanWorkflowDispatch,
  PLAN_PINNED_REVISION_EXECUTE_TITLE,
} from './usePlanImplementationState';
import { reconcileExecutedPlan } from '@/lib/plans/reconcile-tracked-plans';
import { planLinkedExecutionIds } from '@/lib/plans/linked-executions';
import { SHARE_PLAN_GATE_CONTEXT } from '@/lib/share-gate-context';
import { useActivityStore } from '@/stores/activityStore';
import { useChatStore } from '@/stores/chatStore';
import { failureDetails, raisePlanFailure } from '@/stores/actionFailureStore';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';

export interface PlanLinkedExecution {
  readonly id: string;
  readonly label: string;
  readonly status?: string;
  readonly startedAt?: string;
}

export interface UsePlanFollowUpActionsOptions {
  viewedRevision: number | null;
  onImplemented?: (chatId: string) => void;
  onPipelineStarted?: () => void;
}

export interface PlanFollowUpActions {
  linkedExecutions: readonly PlanLinkedExecution[];
  executionsOpen: boolean;
  setExecutionsOpen: Dispatch<SetStateAction<boolean>>;
  implement: () => Promise<void>;
  pipelineModalOpen: boolean;
  openPipelineModal: () => void;
  closePipelineModal: () => void;
  pipelineRunning: boolean;
  pipelineRunError: string | null;
  runPipeline: PlanReadyPipelineModalOnRun;
  shareEnabled: boolean;
  sharing: boolean;
  requestShare: () => void;
  shareModalOpen: boolean;
  closeShareModal: () => void;
  submitShare: (
    request: SharePlanShareRequest,
  ) => Promise<TrackedPlanData | null>;
  submitUnshare: () => Promise<TrackedPlanData | null>;
  shareGateModal: JSX.Element | null;
}

function useLinkedExecutions(
  plan: TrackedPlanData,
): readonly PlanLinkedExecution[] {
  const summaries = usePipelineRunsStore((s) => s.summaries);
  return useMemo((): PlanLinkedExecution[] => {
    const ids = planLinkedExecutionIds(plan, summaries);
    return Array.from(ids).map((id): PlanLinkedExecution => {
      const summary = summaries.find((entry) => entry.id === id);
      return {
        id,
        label: summary?.pipeline_name ?? id.slice(0, 8),
        ...(summary?.status ? { status: summary.status } : {}),
        ...(summary?.started_at ? { startedAt: summary.started_at } : {}),
      };
    });
  }, [plan, summaries]);
}

function useImplementAction(
  plan: TrackedPlanData,
  isPinnedRevision: boolean,
  onImplemented: ((chatId: string) => void) | undefined,
): () => Promise<void> {
  const implement = useCallback(async (): Promise<void> => {
    if (isPinnedRevision) return;
    await implementTrackedPlan(
      plan,
      onImplemented === undefined ? {} : { onChatChosen: onImplemented },
    ).catch((error: unknown) => {
      raisePlanFailure(plan, {
        source: 'plan-implement',
        message: "Couldn't start implementing the plan.",
        ...failureDetails(error),
        retry: implement,
      });
    });
  }, [plan, isPinnedRevision, onImplemented]);
  return implement;
}

interface PipelineRunState {
  pipelineModalOpen: boolean;
  setPipelineModalOpen: Dispatch<SetStateAction<boolean>>;
  pipelineRunning: boolean;
  pipelineRunError: string | null;
  setPipelineRunError: Dispatch<SetStateAction<string | null>>;
  runPipeline: PlanReadyPipelineModalOnRun;
}

function usePipelineRun(
  plan: TrackedPlanData,
  isPinnedRevision: boolean,
  onPipelineStarted: (() => void) | undefined,
): PipelineRunState {
  const markTrackedPlanExecuted = useChatStore(
    (s) => s.markTrackedPlanExecuted,
  );
  const [pipelineModalOpen, setPipelineModalOpen] = useState(false);
  const [pipelineRunning, setPipelineRunning] = useState(false);
  const [pipelineRunError, setPipelineRunError] = useState<string | null>(null);

  const runPipeline = useCallback(
    async (
      _pipelineId: string,
      pipeline: PipelineData,
      inputs: Record<string, string> | undefined,
      selectedRepoId: string | undefined,
      pluginCollectionContext: PipelinePluginCollectionRunContext,
    ): Promise<void> => {
      if (isPinnedRevision) {
        setPipelineRunError(PLAN_PINNED_REVISION_EXECUTE_TITLE);
        return;
      }
      const { projectId, worktreeId } = plan;
      const release = beginPlanWorkflowDispatch(plan);
      if (!release) {
        setPipelineRunError(PLAN_DISPATCH_BUSY_MESSAGE);
        return;
      }
      setPipelineRunning(true);
      setPipelineRunError(null);

      let succeeded = false;
      try {
        const cwd = await window.api.getWorktreePath({
          projectId,
          worktreeId,
          repoId: selectedRepoId,
        });
        const result = await window.pipelines.execute(
          pipeline.content,
          buildPlanReadyExecuteOptions({
            cwd,
            pipeline,
            projectId,
            worktreeId,
            planId: plan.id,
            planContent: plan.content,
            inputs,
            pluginCollectionContext,
          }),
        );

        if (!result.success) {
          setPipelineRunError(result.error ?? 'Workflow execution failed');
          return;
        }

        succeeded = true;
        markTrackedPlanExecuted({ projectId, worktreeId, planId: plan.id });
        await reconcileExecutedPlan({ projectId, worktreeId }, plan.id);
      } catch (error: unknown) {
        setPipelineRunError(extractIpcErrorMessage(error));
      } finally {
        release();
        setPipelineRunning(false);
        if (succeeded) {
          setPipelineModalOpen(false);
          onPipelineStarted?.();
        }
      }
    },
    [plan, isPinnedRevision, markTrackedPlanExecuted, onPipelineStarted],
  );

  return {
    pipelineModalOpen,
    setPipelineModalOpen,
    pipelineRunning,
    pipelineRunError,
    setPipelineRunError,
    runPipeline,
  };
}

interface PlanShareState {
  sharing: boolean;
  setSharing: Dispatch<SetStateAction<boolean>>;
  shareModalOpen: boolean;
  setShareModalOpen: Dispatch<SetStateAction<boolean>>;
  submitShare: PlanFollowUpActions['submitShare'];
  submitUnshare: PlanFollowUpActions['submitUnshare'];
  startShare: () => void;
}

function usePlanShare(
  plan: TrackedPlanData,
  viewedRevision: number | null,
): PlanShareState {
  const shareTrackedPlan = useActivityStore((s) => s.shareTrackedPlan);
  const unshareTrackedPlan = useActivityStore((s) => s.unshareTrackedPlan);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [sharing, setSharing] = useState(false);
  const { projectId, worktreeId, id: planId } = plan;

  const submitShare = useCallback(
    async (request: SharePlanShareRequest): Promise<TrackedPlanData | null> => {
      setSharing(true);
      try {
        return await shareTrackedPlan(projectId, worktreeId, planId, request);
      } finally {
        setSharing(false);
      }
    },
    [projectId, worktreeId, planId, shareTrackedPlan],
  );

  const submitUnshare = useCallback(
    (): Promise<TrackedPlanData | null> =>
      unshareTrackedPlan(projectId, worktreeId, planId),
    [projectId, worktreeId, planId, unshareTrackedPlan],
  );

  const startShare = useCallback((): void => {
    if (viewedRevision !== null) {
      return;
    }
    setShareModalOpen(true);
  }, [viewedRevision]);

  return {
    sharing,
    setSharing,
    shareModalOpen,
    setShareModalOpen,
    submitShare,
    submitUnshare,
    startShare,
  };
}

export function usePlanFollowUpActions(
  plan: TrackedPlanData,
  options: UsePlanFollowUpActionsOptions,
): PlanFollowUpActions {
  const { viewedRevision, onImplemented, onPipelineStarted } = options;
  const linkedExecutions = useLinkedExecutions(plan);
  const [executionsOpen, setExecutionsOpen] = useState(false);
  const isPinnedRevision = viewedRevision !== null;
  const implement = useImplementAction(plan, isPinnedRevision, onImplemented);
  const pipeline = usePipelineRun(plan, isPinnedRevision, onPipelineStarted);
  const share = usePlanShare(plan, viewedRevision);
  const { requestShare: requestGatedShare, shareGateModal } = useShareAccess();
  const shareEntryVisible = useTeamOrgShareEntryVisible(
    hasVisiblePlanShare(plan),
  );

  const { setPipelineModalOpen, setPipelineRunError, pipelineRunning } =
    pipeline;
  const { setShareModalOpen, setSharing, sharing, startShare } = share;

  useEffect(() => {
    setExecutionsOpen(false);
    setPipelineModalOpen(false);
    setPipelineRunError(null);
    setShareModalOpen(false);
    setSharing(false);
  }, [
    plan.id,
    setPipelineModalOpen,
    setPipelineRunError,
    setShareModalOpen,
    setSharing,
  ]);

  useEffect(() => {
    if (isPinnedRevision && !pipelineRunning) {
      setPipelineModalOpen(false);
      setPipelineRunError(null);
    }
  }, [
    isPinnedRevision,
    pipelineRunning,
    setPipelineModalOpen,
    setPipelineRunError,
  ]);

  const openPipelineModal = useCallback((): void => {
    if (isPinnedRevision) return;
    setPipelineRunError(null);
    setPipelineModalOpen(true);
  }, [isPinnedRevision, setPipelineModalOpen, setPipelineRunError]);

  const closePipelineModal = useCallback((): void => {
    if (pipelineRunning) {
      return;
    }
    setPipelineModalOpen(false);
    setPipelineRunError(null);
  }, [pipelineRunning, setPipelineModalOpen, setPipelineRunError]);

  const requestShare = useCallback((): void => {
    requestGatedShare(SHARE_PLAN_GATE_CONTEXT, startShare);
  }, [requestGatedShare, startShare]);

  const closeShareModal = useCallback((): void => {
    if (sharing) {
      return;
    }
    setShareModalOpen(false);
  }, [sharing, setShareModalOpen]);

  return {
    linkedExecutions,
    executionsOpen,
    setExecutionsOpen,
    implement,
    pipelineModalOpen: pipeline.pipelineModalOpen,
    openPipelineModal,
    closePipelineModal,
    pipelineRunning,
    pipelineRunError: pipeline.pipelineRunError,
    runPipeline: pipeline.runPipeline,
    shareEnabled: shareEntryVisible,
    sharing,
    requestShare,
    shareModalOpen: share.shareModalOpen,
    closeShareModal,
    submitShare: share.submitShare,
    submitUnshare: share.submitUnshare,
    shareGateModal,
  };
}
