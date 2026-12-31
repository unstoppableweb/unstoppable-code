import { useCallback, useMemo, useState, type JSX } from 'react';
import { useWorktreeReviewApprovalInputs } from '@/lib/review-approval-run-owner';
import {
  PipelineTriggerModal,
  type PipelinePluginCollectionRunContext,
  type PipelineRunContextReview,
} from './PipelineTriggerModal';
import type { PipelineWatcherSelection } from './usePipelineRunWatcher';
import type {
  PipelineData,
  PipelineExecutionScope,
} from '@canopy/execution-engine/types/pipeline';
import {
  PIPELINE_RUN_CONTEXT_COPY,
  PipelineRunContextFields,
  type PipelineRunLocation,
  type PipelineRunOn,
} from '@canopy/ui-app/workflows';
import type { WatcherRecipientGroup } from '@/components/watchers/WatcherRecipientPicker';
import { isCoworkChatTarget } from '@/lib/cowork';
import { useEarlyAccessTitle } from '@/lib/earlyAccessTitles';
import { usePipelineWorktreeContext } from './usePipelineWorktreeContext';
import {
  cloudRunSourceUnavailable,
  loadPipelineRunOn,
  savePipelineRunOn,
  usePipelineCloudRuns,
} from './pipelineRunOn';
import {
  usePipelineRunOwnerChoices,
  usePipelineRunOwnerSelection,
} from './usePipelineRunOwnerChoices';
import {
  resolveWorkflowsRunContext,
  type PipelineRunDestination,
  type ResolvedRunContext,
} from './workflowsRunContext';

export type { PipelineRunDestination } from './workflowsRunContext';

export type DispatchPipelinePluginCollectionContext =
  PipelinePluginCollectionRunContext;

interface DispatchPipelineModalProps {
  projectId?: string;
  worktreeId?: string;
  initialPipelineId?: string;
  onClose: () => void;
  onRun: (
    pipeline: PipelineData,
    inputs: Record<string, string>,
    selectedRepoId: string | undefined,
    pluginCollectionContext: PipelinePluginCollectionRunContext,
  ) => Promise<void>;
  isRunning?: boolean;
  runError?: string | null;
  onClearError?: () => void;
  watcherRecipientGroups?: WatcherRecipientGroup[];
  onWatcherSelectionChange?: (
    selection: PipelineWatcherSelection | null,
  ) => void;
}

export function DispatchPipelineModal({
  projectId,
  worktreeId,
  initialPipelineId,
  onClose,
  onRun,
  isRunning = false,
  runError = null,
  onClearError,
  watcherRecipientGroups,
  onWatcherSelectionChange,
}: DispatchPipelineModalProps): JSX.Element {
  const title = useEarlyAccessTitle('Dispatch Pipeline');
  const { cwd, cwdResolved, repoChoices } = usePipelineWorktreeContext(
    projectId,
    worktreeId,
  );
  const reviewApprovalInputs = useWorktreeReviewApprovalInputs(
    projectId,
    worktreeId,
  );

  const isCowork = projectId !== undefined && isCoworkChatTarget(projectId);
  const executionScope = isCowork
    ? 'directory'
    : cwd
      ? 'worktree'
      : 'directory';

  const handleRun = async (
    _pipelineId: string,
    pipeline: PipelineData,
    inputs: Record<string, string> | undefined,
    selectedRepoId: string | undefined,
    pluginCollectionContext: PipelinePluginCollectionRunContext,
  ): Promise<void> => {
    await onRun(
      pipeline,
      inputs ?? {},
      selectedRepoId,
      pluginCollectionContext,
    );
  };

  return (
    <PipelineTriggerModal
      triggerType="dispatch"
      labels={{
        title,
        selectSubtitle: 'Select a workflow with dispatch trigger',
        emptyMessage: 'No workflows with dispatch trigger found',
      }}
      cwd={cwd}
      contextPending={!cwdResolved}
      repoChoices={repoChoices}
      executionScope={executionScope}
      initialPipelineId={initialPipelineId}
      onClose={onClose}
      onRun={handleRun}
      isRunning={isRunning}
      runError={runError}
      onClearError={onClearError}
      watcherRecipientGroups={watcherRecipientGroups}
      onWatcherSelectionChange={onWatcherSelectionChange}
      reviewApprovalInputs={reviewApprovalInputs}
    />
  );
}

interface WorkflowsRunPipelineModalProps {
  currentTarget?: { projectId: string; worktreeId: string };
  initialPipelineId?: string;
  startOnSettings?: boolean;
  onClose: () => void;
  onRun: (
    pipeline: PipelineData,
    inputs: Record<string, string>,
    selectedRepoId: string | undefined,
    pluginCollectionContext: PipelinePluginCollectionRunContext,
    destination: PipelineRunDestination,
    runOn: PipelineRunOn,
  ) => Promise<void>;
  isRunning?: boolean;
  waiting?: boolean;
  runError?: string | null;
  onClearError?: () => void;
  reloadToken?: number;
  watcherRecipientGroups?: WatcherRecipientGroup[];
  onWatcherSelectionChange?: (
    selection: PipelineWatcherSelection | null,
  ) => void;
}

export function WorkflowsRunPipelineModal({
  currentTarget,
  initialPipelineId,
  startOnSettings = false,
  onClose,
  onRun,
  isRunning = false,
  waiting = false,
  runError = null,
  onClearError,
  reloadToken,
  watcherRecipientGroups,
  onWatcherSelectionChange,
}: WorkflowsRunPipelineModalProps): JSX.Element {
  const title = useEarlyAccessTitle('Run pipeline');
  const { cwd, cwdResolved, repoChoices } = usePipelineWorktreeContext(
    currentTarget?.projectId,
    currentTarget?.worktreeId,
  );
  const taskScope: PipelineExecutionScope | undefined =
    currentTarget === undefined
      ? undefined
      : isCoworkChatTarget(currentTarget.projectId) || !cwd
        ? 'directory'
        : 'worktree';
  const executionScopes = useMemo(
    (): readonly PipelineExecutionScope[] =>
      taskScope === undefined ? ['global'] : ['global', taskScope],
    [taskScope],
  );
  const choices = usePipelineRunOwnerChoices();
  const selection = usePipelineRunOwnerSelection(choices);
  const [ownerReread, setOwnerReread] = useState(0);
  const rereadPipeline = useCallback((): void => {
    setOwnerReread((current) => current + 1);
  }, []);
  const [chosenLocation, setChosenLocation] = useState<{
    pipelineId: string;
    location: PipelineRunLocation;
  } | null>(null);

  const cloudRuns = usePipelineCloudRuns();
  const [chosenRunOn, setChosenRunOn] = useState<{
    pipelineId: string;
    runOn: PipelineRunOn;
  } | null>(null);
  const runOnFor = useCallback(
    (
      pipeline: PipelineData,
    ): { value: PipelineRunOn; unavailable?: string } => {
      if (cloudRuns.pipelineCloudRuns !== true) return { value: 'local' };
      const unavailable = cloudRunSourceUnavailable(pipeline);
      if (unavailable !== undefined) return { value: 'local', unavailable };
      return {
        value:
          chosenRunOn?.pipelineId === pipeline.info.id
            ? chosenRunOn.runOn
            : (loadPipelineRunOn(pipeline.info.id) ?? 'local'),
      };
    },
    [chosenRunOn, cloudRuns.pipelineCloudRuns],
  );

  const resolve = useCallback(
    (pipeline: PipelineData): ResolvedRunContext =>
      resolveWorkflowsRunContext({
        pipeline,
        taskScope,
        chosenLocation:
          chosenLocation?.pipelineId === pipeline.info.id
            ? chosenLocation.location
            : undefined,
        runOn: runOnFor(pipeline).value,
        choices,
        selection,
        rereadPipeline,
      }),
    [choices, chosenLocation, rereadPipeline, runOnFor, selection, taskScope],
  );

  const runContextReview = useCallback(
    (pipeline: PipelineData): PipelineRunContextReview => {
      const context = resolve(pipeline);
      const global = context.location === 'global';
      const runOn = runOnFor(pipeline);
      const cloud = runOn.value === 'cloud';
      const cloudBlockedReason =
        cloud && !global && taskScope !== 'worktree'
          ? PIPELINE_RUN_CONTEXT_COPY.cloudDestinationUnavailable
          : undefined;
      return {
        fields: (
          <PipelineRunContextFields
            disabled={isRunning || waiting}
            runOn={{
              capabilities: cloudRuns,
              value: runOn.value,
              onChange: (value: PipelineRunOn): void => {
                setChosenRunOn({ pipelineId: pipeline.info.id, runOn: value });
                savePipelineRunOn(pipeline.info.id, value);
                onClearError?.();
              },
              ...(runOn.unavailable !== undefined
                ? { cloudUnavailableReason: runOn.unavailable }
                : {}),
              ...(cloudBlockedReason !== undefined
                ? { cloudBlockedReason }
                : {}),
            }}
            {...(context.showLocation
              ? {
                  location: {
                    value: context.location,
                    currentTaskUnavailable: context.currentTaskUnavailable,
                    onChange: (location: PipelineRunLocation): void => {
                      setChosenLocation({
                        pipelineId: pipeline.info.id,
                        location,
                      });
                      onClearError?.();
                    },
                  },
                }
              : {})}
            {...(context.owner ? { owner: context.owner } : {})}
          />
        ),
        needsReview:
          global ||
          context.showLocation ||
          cloudRuns.pipelineCloudRuns === true,
        runBlocked:
          context.runBlocked || cloudBlockedReason !== undefined || waiting,
        ...(context.blockedReason !== undefined
          ? { blockedReason: context.blockedReason }
          : {}),
        targeted: !global && !cloud,
        repositoryApplies: !global,
        executesElsewhere: cloud,
      };
    },
    [cloudRuns, isRunning, onClearError, resolve, runOnFor, taskScope, waiting],
  );

  const handleRun = async (
    _pipelineId: string,
    pipeline: PipelineData,
    inputs: Record<string, string> | undefined,
    selectedRepoId: string | undefined,
    pluginCollectionContext: PipelinePluginCollectionRunContext,
  ): Promise<void> => {
    const context = resolve(pipeline);
    if (context.runBlocked) return;
    const runOn = runOnFor(pipeline).value;
    if (
      runOn === 'cloud' &&
      context.location !== 'global' &&
      taskScope !== 'worktree'
    )
      return;
    let destination: PipelineRunDestination;
    if (context.location === 'current-task') {
      if (!currentTarget) return;
      destination = {
        kind: 'current-task',
        ...currentTarget,
        ...(runOn === 'cloud' && context.ownerValue !== null
          ? { cloudOwner: context.ownerValue }
          : {}),
      };
    } else {
      const owner = context.ownerValue ?? '';
      destination = {
        kind: 'global',
        owner,
        ...(context.requestedOwner !== undefined
          ? { requestedOwner: context.requestedOwner }
          : {}),
        ownerLabel:
          choices.status === 'ready' ? choices.labelFor(owner) : owner,
        outsideNavigation:
          choices.status === 'ready' &&
          choices.navigationOwner !== null &&
          choices.navigationOwner !== owner,
      };
    }
    await onRun(
      pipeline,
      inputs ?? {},
      selectedRepoId,
      pluginCollectionContext,
      destination,
      runOn,
    );
  };

  return (
    <PipelineTriggerModal
      triggerType="dispatch"
      labels={{
        title,
        selectSubtitle: 'Select a pipeline to run',
        emptyMessage: 'No pipelines available for this context.',
      }}
      cwd={cwd}
      contextPending={!cwdResolved}
      repoChoices={repoChoices}
      executionScopes={executionScopes}
      runContextReview={runContextReview}
      reloadToken={(reloadToken ?? 0) + ownerReread}
      initialPipelineId={initialPipelineId}
      startOnSettings={startOnSettings}
      onClose={onClose}
      onRun={handleRun}
      isRunning={isRunning}
      settingsLocked={waiting}
      runError={runError}
      onClearError={onClearError}
      runLoadingLabel="Starting…"
      watcherRecipientGroups={watcherRecipientGroups}
      onWatcherSelectionChange={onWatcherSelectionChange}
    />
  );
}
