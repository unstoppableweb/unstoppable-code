import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  getExecutionHarnessForModel,
  resolveProviderModelConfig,
  type AgentModelConfig,
  type ChatModel,
  type ThinkingLevel,
  type TrackedPlanData,
  type TrackedPlansUpdatedEvent,
} from '@canopy/desktop-shared/types';
import {
  createPlanDiagramScheduler,
  type PlanDiagramGeneration,
  type PlanDiagramKey,
  type PlanDiagramScheduleStatus,
} from '@canopy/core-runtime/node/plans';
import {
  addPlanContentChangeListener,
  getTrackedPlan,
  removePlanContentChangeListener,
  removePlanDiagramArtifact,
  setPlanDiagramArtifact,
} from '../lib/plan-persistence';
import { isUnavailableLocalModel } from '../lib/model-availability';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { readPreferencesFile } from '../lib/preferences-store';
import { sendToWindow } from '../lib/window-send';
import {
  finalizeObservedHelperTask,
  startObservedHelperTask,
  type ObservedHelperUsage,
} from '../lib/helper-observed-task';
import {
  generateDataModelDiffDiagram,
  generateLogicDiffDiagram,
  generateSequenceDiagram,
} from '../lib/plan-diagram-generator';
import { createHelperTranscriptObserver } from '../lib/helper-transcript-observer';
import { getMainWindow } from '../lib/main-window-focus';

type WindowTarget = () => BrowserWindow | null;

interface DiagramRunSettings {
  model: ChatModel;
  modelConfig: AgentModelConfig;
  thinkingLevel: ThinkingLevel;
  repoPath: string;
}

type DiagramRun = PlanDiagramGeneration<TrackedPlanData, DiagramRunSettings>;

const TASK_LABELS: Record<PlanDiagramKey, string> = {
  sequence: 'Plan Sequence Diagram',
  logicDiff: 'Plan Logic Diagram',
  dataModelDiff: 'Plan Data Model Diagram',
};

const diagramModelUnavailableMessage = (model: ChatModel): string =>
  `No execution harness is available for diagram model "${model}".`;

async function readDiagramSettings(): Promise<
  | {
      model: ChatModel;
      modelConfig: AgentModelConfig;
      thinkingLevel: ThinkingLevel;
    }
  | { unavailable: string }
> {
  const preferences = await readPreferencesFile();
  const model = preferences.planDiagramModel;
  const thinkingLevel = preferences.planDiagramThinkingLevel;
  const executionHarness = getExecutionHarnessForModel(model);
  if (!executionHarness) {
    return { unavailable: diagramModelUnavailableMessage(model) };
  }
  const modelConfig = resolveProviderModelConfig(
    executionHarness,
    { thinkingLevel },
    preferences.providerModelConfigDefaults,
  );
  return { model, modelConfig, thinkingLevel };
}

function generatorOptions(run: DiagramRun): {
  userInitiated: boolean;
  planText: string;
  repoPath: string;
  projectId: string;
  model: ChatModel;
  modelConfig: AgentModelConfig;
  thinkingLevel: ThinkingLevel;
  transcriptObserver: ReturnType<typeof createHelperTranscriptObserver>;
} {
  return {
    userInitiated: run.attended,
    planText: run.plan.content,
    repoPath: run.settings.repoPath,
    projectId: run.ref.projectId,
    model: run.settings.model,
    modelConfig: run.settings.modelConfig,
    thinkingLevel: run.settings.thinkingLevel,
    transcriptObserver: createHelperTranscriptObserver(run.taskKey),
  };
}

function emitPlanUpdated(plan: TrackedPlanData, getWindow: WindowTarget): void {
  const worktreeId = worktreeIdForSavedReference(
    plan.projectId,
    plan.worktreeId,
  );
  const event: TrackedPlansUpdatedEvent = {
    projectId: plan.projectId,
    worktreeId,
    plan: { ...plan, worktreeId },
  };
  sendToWindow(getWindow(), IPC_CHANNELS.trackedPlansUpdated, event);
}

const scheduler = createPlanDiagramScheduler<
  TrackedPlanData,
  WindowTarget,
  DiagramRunSettings,
  ObservedHelperUsage
>({
  getPlan: (ref) => getTrackedPlan(ref.projectId, ref.worktreeId, ref.planId),
  async prepare(ref) {
    const settings = await readDiagramSettings();
    if ('unavailable' in settings) throw new Error(settings.unavailable);
    return {
      ...settings,
      repoPath: resolveWorktreeCwd(ref.projectId, ref.worktreeId),
    };
  },
  generateSequence: (run) => generateSequenceDiagram(generatorOptions(run)),
  generateLogicDiff: (run) => generateLogicDiffDiagram(generatorOptions(run)),
  generateDataModelDiff: (run) =>
    generateDataModelDiffDiagram(generatorOptions(run)),
  startTask(kind, run) {
    startObservedHelperTask({
      taskKey: run.taskKey,
      eventType: 'worktree_plan_diagram',
      label: TASK_LABELS[kind],
      model: run.settings.model,
      modelConfig: run.settings.modelConfig,
      auditContext: {
        projectId: run.ref.projectId,
        worktreeId: run.ref.worktreeId,
        planId: run.ref.planId,
      },
    });
  },
  finishTask: (taskKey, outcome, message, usage) =>
    finalizeObservedHelperTask(taskKey, outcome, message, usage),
  writeArtifact: (ref, kind, artifact) =>
    setPlanDiagramArtifact(
      ref.projectId,
      ref.worktreeId,
      ref.planId,
      kind,
      artifact,
    ),
  removeDataModelArtifact: (ref, expectedRevision) =>
    removePlanDiagramArtifact(
      ref.projectId,
      ref.worktreeId,
      ref.planId,
      expectedRevision,
    ),
  planUpdated: emitPlanUpdated,
});

export function schedulePlanDiagramGeneration(
  plan: TrackedPlanData,
  getWindow: WindowTarget,
): void {
  scheduler.schedule(plan, getWindow);
}

export function followPlanContentChanges(getWindow: WindowTarget): () => void {
  const listener = (plan: TrackedPlanData): void =>
    schedulePlanDiagramGeneration(plan, getWindow);
  addPlanContentChangeListener(listener);
  return () => removePlanContentChangeListener(listener);
}

export function requestPlanDiagramGeneration(
  plan: TrackedPlanData,
  attended: boolean,
): Exclude<PlanDiagramScheduleStatus, 'debounced'> {
  const status = scheduler.schedule(plan, getMainWindow, {
    immediate: true,
    attended,
  });
  return status === 'queued' ? 'queued' : 'started';
}

export async function planDiagramModelUnavailable(): Promise<string | null> {
  const settings = await readDiagramSettings();
  if ('unavailable' in settings) return settings.unavailable;
  return isUnavailableLocalModel(settings.model)
    ? diagramModelUnavailableMessage(settings.model)
    : null;
}
