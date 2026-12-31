import {
  IPC_CHANNELS,
  getExecutionHarnessForModel,
  resolveProviderModelConfig,
  type AgentModelConfig,
  type ChatModel,
  type CodeReviewFile,
  type CodeReviewUpdatedEvent,
  type DataModelDiffDiagram,
  type LogicDiffDiagram,
  type ReviewAnnotationSet,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import type {
  ReviewArtifactKey,
  ReviewSchedulerPorts,
} from '@canopy/core-runtime/node/review/scheduler';
import { ReviewModelUnavailableError } from '@canopy/core-runtime/node/review/daemon-review-control';
import {
  CodeReviewStateAdmissionError,
  readCodeReviewState,
  readCodeReviewStateProjection,
  reevaluateReviewAnchors,
  removeCodeReviewDiagramArtifact,
  setCodeReviewArmed,
  setCodeReviewArtifact,
  skippedCommentThreadsField,
} from '../lib/code-review-persistence';
import {
  buildReviewDiffBundle,
  computeReviewFingerprint,
  listReviewRepos,
  type ReviewRepoRef,
} from '../lib/code-review-diff';
import {
  generateReviewAnnotations,
  generateReviewDataModelDiff,
  generateReviewLogicDiff,
  sanitizeReviewAnnotations,
} from '../lib/code-review-generator';
import { getCodeReviewTargetSync } from '../lib/code-review-registry';
import { readPreferencesFile } from '../lib/preferences-store';
import { sendToAllWindows } from '../lib/window-send';
import {
  finalizeObservedHelperTask,
  startObservedHelperTask,
} from '../lib/helper-observed-task';
import { createHelperTranscriptObserver } from '../lib/helper-transcript-observer';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  drainCodeReviewTasks,
  isCodeReviewScopeStopped,
  runCodeReviewTask,
} from '../lib/code-review-deletion-fence';

interface DesktopReviewData {
  annotations: ReviewAnnotationSet;
  logicDiff: LogicDiffDiagram;
  dataModelDiff: DataModelDiffDiagram;
}

type DesktopReviewSettings = Awaited<ReturnType<typeof readPreferencesFile>>;

interface DesktopReviewSelection {
  model: ChatModel;
  modelConfig: AgentModelConfig;
  thinkingLevel: ThinkingLevel;
}

type DesktopReviewUsage = Awaited<
  ReturnType<typeof generateReviewAnnotations>
>['usage'];

export type DesktopReviewSchedulerPorts = ReviewSchedulerPorts<
  DesktopReviewData,
  CodeReviewFile,
  ReviewRepoRef,
  DesktopReviewSettings,
  DesktopReviewSelection,
  DesktopReviewUsage,
  ReturnType<typeof setTimeout>
>;

const OBSERVED_TASKS: Record<
  ReviewArtifactKey,
  {
    prefix: string;
    eventType: 'code_review_annotations' | 'code_review_diagram';
    label: string;
  }
> = {
  annotations: {
    prefix: 'helper:code-review-annotations',
    eventType: 'code_review_annotations',
    label: 'Review Annotations',
  },
  logicDiff: {
    prefix: 'helper:code-review-logic-diagram',
    eventType: 'code_review_diagram',
    label: 'Review Logic Diagram',
  },
  dataModelDiff: {
    prefix: 'helper:code-review-data-model-diagram',
    eventType: 'code_review_diagram',
    label: 'Review Data Model Diagram',
  },
};

/**
 * The desktop's effects for the core review scheduler, over the modules the
 * Electron scheduler called. Each port returns its call's promise as it is:
 * an extra async wrapper would move every later await by a turn and change
 * the order the equivalence golden compares.
 */
export function createDesktopReviewSchedulerPorts(): DesktopReviewSchedulerPorts {
  return {
    store: {
      projection: (scope) =>
        readCodeReviewStateProjection(scope.projectId, scope.worktreeId),
      file: (scope) => readCodeReviewState(scope.projectId, scope.worktreeId),
      setArmed: (scope) =>
        setCodeReviewArmed(scope.projectId, scope.worktreeId),
      setArtifact: (scope, write) =>
        setCodeReviewArtifact(
          scope.projectId,
          scope.worktreeId,
          write.key,
          write.artifact,
        ),
      removeDiagram: (scope, key, fingerprint) =>
        removeCodeReviewDiagramArtifact(
          scope.projectId,
          scope.worktreeId,
          key,
          fingerprint,
        ),
      reevaluateAnchors: (scope) =>
        reevaluateReviewAnchors(scope.projectId, scope.worktreeId),
    },
    diff: {
      repos: (scope) => listReviewRepos(scope.projectId, scope.worktreeId),
      fingerprint: (repos) => computeReviewFingerprint(repos),
      bundle: (repos) => buildReviewDiffBundle(repos),
    },
    settings: {
      read: () => readPreferencesFile(),
      select: (preferences) => {
        const model = preferences.codeReviewModel;
        const thinkingLevel = preferences.codeReviewThinkingLevel;
        const executionHarness = getExecutionHarnessForModel(model);
        if (!executionHarness) {
          throw new ReviewModelUnavailableError(
            `No execution harness is available for review model "${model}".`,
          );
        }
        const modelConfig = resolveProviderModelConfig(
          executionHarness,
          { thinkingLevel },
          preferences.providerModelConfigDefaults,
        );
        return { model, modelConfig, thinkingLevel };
      },
    },
    generator: {
      annotations: (request) =>
        generateReviewAnnotations(generatorOptions(request)),
      sanitizeAnnotations: (value, repos) =>
        sanitizeReviewAnnotations(value, repos),
      logicDiff: (request) =>
        generateReviewLogicDiff(generatorOptions(request)),
      dataModelDiff: (request) =>
        generateReviewDataModelDiff(generatorOptions(request)),
    },
    observe: {
      start: (key, scope, fingerprint, selection) => {
        const task = OBSERVED_TASKS[key];
        const taskKey = `${task.prefix}:${scope.projectId}/${scope.worktreeId}:${fingerprint}`;
        startObservedHelperTask({
          taskKey,
          eventType: task.eventType,
          label: task.label,
          model: selection.model,
          modelConfig: selection.modelConfig,
          auditContext: {
            projectId: scope.projectId,
            worktreeId: scope.worktreeId,
          },
        });
        return taskKey;
      },
      finalize: (taskKey, outcome, message, usage) =>
        finalizeObservedHelperTask(taskKey, outcome, message, usage),
    },
    registry: { resolve: (scopeKey) => getCodeReviewTargetSync(scopeKey) },
    fence: {
      stopped: (scope) =>
        isCodeReviewScopeStopped(scope.projectId, scope.worktreeId),
      run: (scope, task, onStopped) =>
        runCodeReviewTask(scope, task, onStopped),
      drain: (scope) => drainCodeReviewTasks(scope.projectId, scope.worktreeId),
    },
    publish: {
      publish: (scope, review, fingerprint) => {
        const event: CodeReviewUpdatedEvent = {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          fingerprint,
          review,
          ...skippedCommentThreadsField(scope.projectId, scope.worktreeId),
        };
        sendToAllWindows(IPC_CHANNELS.codeReviewUpdated, event);
      },
    },
    clock: {
      setTimeout: (run, ms) => setTimeout(run, ms),
      clearTimeout: (handle) => clearTimeout(handle),
      setInterval: (run, ms) => {
        const timer = setInterval(run, ms);
        timer.unref?.();
        return timer;
      },
      clearInterval: (handle) => clearInterval(handle),
      nowIso: () => new Date().toISOString(),
    },
    log: {
      backgroundFailure: (scope, error) =>
        logMainProcessWarn(
          '[code-review] background review failed',
          error instanceof CodeReviewStateAdmissionError
            ? {
                ...scope,
                code: error.code,
                namespace: error.namespace,
                reason: error.reason,
              }
            : { ...scope, error },
        ),
    },
  };
}

function generatorOptions(request: {
  scope: { projectId: string };
  diffBundleText: string;
  repoPath: string;
  selection: DesktopReviewSelection;
  taskKey: string;
  userInitiated: boolean;
  signal?: AbortSignal;
}): Parameters<typeof generateReviewAnnotations>[0] {
  return {
    diffBundleText: request.diffBundleText,
    repoPath: request.repoPath,
    projectId: request.scope.projectId,
    model: request.selection.model,
    modelConfig: request.selection.modelConfig,
    thinkingLevel: request.selection.thinkingLevel,
    transcriptObserver: createHelperTranscriptObserver(request.taskKey),
    userInitiated: request.userInitiated,
    ...(request.signal ? { signal: request.signal } : {}),
  };
}
