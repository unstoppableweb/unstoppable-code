import type {
  PipelineData,
  PipelineExecutionScope,
} from '@canopy/execution-engine/types/pipeline';
import {
  PIPELINE_RUN_CONTEXT_COPY,
  type PipelineRunLocation,
  type PipelineRunOn,
  type PipelineRunOwnerField,
} from '@canopy/ui-app/workflows';
import { pipelineSupportsExecutionScope } from '@/lib/pipelineExecutionScope';
import type { PipelineRunOwnerChoices } from './usePipelineRunOwnerChoices';

export type PipelineRunDestination =
  | {
      kind: 'global';
      requestedOwner?: string;
      owner: string;
      ownerLabel: string;
      outsideNavigation: boolean;
    }
  | {
      kind: 'current-task';
      projectId: string;
      worktreeId: string;
      cloudOwner?: string;
    };

export interface ResolvedRunContext {
  location: PipelineRunLocation;
  showLocation: boolean;
  currentTaskUnavailable: boolean;
  owner: PipelineRunOwnerField | null;
  requestedOwner: string | undefined;
  ownerValue: string | null;
  runBlocked: boolean;
  blockedReason?: string;
}

export function resolveWorkflowsRunContext({
  pipeline,
  taskScope,
  chosenLocation,
  runOn = 'local',
  choices,
  selection,
  rereadPipeline,
}: {
  pipeline: PipelineData;
  taskScope: PipelineExecutionScope | undefined;
  chosenLocation: PipelineRunLocation | undefined;
  runOn?: PipelineRunOn;
  choices: PipelineRunOwnerChoices;
  selection: {
    value: string | null;
    stale: boolean;
    choose: (owner: string) => void;
  };
  rereadPipeline?: () => void;
}): ResolvedRunContext {
  const supportsGlobal =
    pipeline.info.source !== 'project' &&
    pipelineSupportsExecutionScope(pipeline.info, 'global');
  const supportsTask = pipelineSupportsExecutionScope(
    pipeline.info,
    taskScope ?? 'worktree',
  );
  const currentTaskUnavailable = taskScope === undefined || !supportsTask;
  const location: PipelineRunLocation = !supportsGlobal
    ? 'current-task'
    : currentTaskUnavailable
      ? 'global'
      : (chosenLocation ?? (runOn === 'cloud' ? 'global' : 'current-task'));
  const base = {
    location,
    showLocation: supportsGlobal && supportsTask,
    currentTaskUnavailable,
  };
  if (
    location === 'current-task' &&
    (runOn !== 'cloud' || currentTaskUnavailable)
  ) {
    return {
      ...base,
      owner: null,
      requestedOwner: undefined,
      ownerValue: null,
      runBlocked: currentTaskUnavailable,
      ...(currentTaskUnavailable
        ? { blockedReason: PIPELINE_RUN_CONTEXT_COPY.currentTaskUnavailable }
        : {}),
    };
  }
  if (choices.status === 'loading') {
    return {
      ...base,
      owner: { kind: 'loading' },
      requestedOwner: undefined,
      ownerValue: null,
      runBlocked: true,
    };
  }
  if (pipeline.localRunOwnerUnreadable === true) {
    return {
      ...base,
      owner: { kind: 'error', onRetry: rereadPipeline ?? ((): void => {}) },
      requestedOwner: undefined,
      ownerValue: null,
      runBlocked: true,
    };
  }
  if (choices.status === 'error') {
    return {
      ...base,
      owner: { kind: 'error', onRetry: choices.retry },
      requestedOwner: undefined,
      ownerValue: null,
      runBlocked: true,
    };
  }
  const savedOwner = pipeline.localRunOwner;
  if (savedOwner !== undefined) {
    return {
      ...base,
      owner: { kind: 'fixed', label: choices.labelFor(savedOwner) },
      requestedOwner: undefined,
      ownerValue: savedOwner,
      runBlocked: false,
    };
  }
  if (choices.personalOnly && !selection.stale) {
    const personal = choices.options[0]?.value ?? 'personal';
    return {
      ...base,
      owner: { kind: 'fixed', label: choices.labelFor(personal) },
      requestedOwner: personal,
      ownerValue: personal,
      runBlocked: false,
    };
  }
  return {
    ...base,
    owner: {
      kind: 'choose',
      options: choices.options,
      value: selection.value,
      onChange: selection.choose,
      stale: selection.stale,
    },
    requestedOwner: selection.value ?? undefined,
    ownerValue: selection.value,
    runBlocked: selection.value === null,
  };
}
