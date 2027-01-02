import type { ComponentProps, JSX } from 'react';
import { ATTACH_WORKFLOW_COPY, CreateWorkflowButton } from '@canopy/ui-app';
import {
  PipelineTriggerModal,
  type PipelineRepoChoice,
  type PipelinePluginCollectionRunContext,
} from '@/components/activity/PipelineTriggerModal';
import type { PipelineExecutionScope } from '@canopy/protocol/pipelines';
import type { PipelineWatcherSelection } from '@/components/activity/usePipelineRunWatcher';
import type {
  PipelineData,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';
import type { WatcherRecipientGroup } from '@/components/watchers/WatcherRecipientPicker';

interface TaskReadyPipelineModalProps {
  cwd?: string;
  repoChoices?: PipelineRepoChoice[];
  executionScope?: PipelineExecutionScope;
  initialPipelineId?: string;
  initialPipelineSource?: PipelineInfo['source'];
  initialInputs?: Record<string, string>;
  onClose: () => void;
  onRun: (
    pipelineId: string,
    pipeline: PipelineData,
    inputs: Record<string, string> | undefined,
    selectedRepoId: string | undefined,
    pluginCollectionContext: PipelinePluginCollectionRunContext,
  ) => Promise<void>;
  isRunning?: boolean;
  runError?: string | null;
  watcherRecipientGroups?: WatcherRecipientGroup[];
  onWatcherSelectionChange?: (
    selection: PipelineWatcherSelection | null,
  ) => void;
  attach?: { onCreateWorkflow: () => void };
  review?: {
    selectedRepoId: string | undefined;
    settings: NonNullable<
      ComponentProps<typeof PipelineTriggerModal>['initialRunSettings']
    >;
  };
}

export function TaskReadyPipelineModal({
  cwd,
  repoChoices,
  executionScope: executionScopeOverride,
  initialPipelineId,
  initialPipelineSource,
  initialInputs,
  onClose,
  onRun,
  isRunning = false,
  runError = null,
  watcherRecipientGroups,
  onWatcherSelectionChange,
  attach,
  review,
}: TaskReadyPipelineModalProps): JSX.Element {
  const executionScope =
    executionScopeOverride ?? (cwd ? 'worktree' : 'directory');

  return (
    <PipelineTriggerModal
      triggerType="task_ready"
      labels={{
        title: attach ? ATTACH_WORKFLOW_COPY.title : 'Run task workflow',
        selectSubtitle: attach
          ? ATTACH_WORKFLOW_COPY.subtitle
          : 'Select a workflow with task_ready trigger',
        emptyMessage: 'No workflows with task_ready trigger found',
      }}
      {...(attach
        ? {
            runLabel: ATTACH_WORKFLOW_COPY.insertLabel,
            saveModelDefaultsOnSubmit: false,
            leadingAction: (
              <CreateWorkflowButton
                onCreate={attach.onCreateWorkflow}
                dataTestId="pipeline-trigger-modal-create"
              />
            ),
          }
        : {})}
      cwd={cwd}
      repoChoices={repoChoices}
      executionScope={executionScope}
      initialPipelineId={initialPipelineId}
      {...(initialPipelineSource === undefined
        ? {}
        : { initialPipelineSource })}
      initialInputs={initialInputs}
      {...(review
        ? {
            initialRunSettings: review.settings,
            ...(review.selectedRepoId === undefined
              ? {}
              : { defaultRepoId: review.selectedRepoId }),
          }
        : {})}
      onClose={onClose}
      onRun={onRun}
      isRunning={isRunning}
      runError={runError}
      watcherRecipientGroups={watcherRecipientGroups}
      onWatcherSelectionChange={onWatcherSelectionChange}
    />
  );
}
