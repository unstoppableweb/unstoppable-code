import type { PipelineLaunchSecrets } from './launch-secrets';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import type { ResourceContextInput } from '@canopy/execution-engine/lib/resource-context-policy';
import type { ChildPipelineAuthorization } from './child-pipeline-resolver';
import {
  buildExpressionAssets,
  buildExpressionContext,
  cascadeEnv,
  inputsToEnv,
  rehydrateJobContext,
  type ExpressionAssetsContext,
  type ExpressionCanopyContext,
  type ExpressionContext,
  type ExpressionJobState,
  type ExpressionNeedsState,
} from './execution-context';
import { randomUUID } from 'node:crypto';
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { evaluateCondition } from './expression-evaluator';
import { keepActionProgress } from './action-progress';
import { keepStoppedChild, runsElsewhere } from './child-resume';
import type { EarlierStep } from './action-use';
import { interpolateNormalizedStep } from './step-interpolation';
import {
  childStepInputReader,
  interpolateKeptText,
} from '../../../pipelines/inline-child-workflow';
import { FIRST_JOB_ITERATION } from '@canopy/protocol/pipelines';
import {
  createPendingStep,
  isStepTerminal,
  snapshotIterationAttempt,
  snapshotRetryAttempt,
} from './retry-utils';
import {
  extractInputRequest,
  extractReportOutputs,
  getStepLogFilePath,
  runStep,
  sanitizePauseControlOutputKeys,
  sanitizeReportOutputKeys,
  sanitizeRestartOutputKeys,
  stepRequestedPause,
  stepRequestedRestart,
  type StepLogMetadata,
} from './step-runner';
import type {
  ExecutionEvent,
  ExecutionRuntime,
  JobResult,
  NormalizedJob,
  NormalizedPipeline,
  NormalizedStep,
  StepOutputEvent,
  StepResult,
} from './types';
import type {
  PipelineAgentChatAddress,
  PipelineExecutionInitiator,
  PipelineExecutionScope,
  PipelineModelAlias,
  PipelineModelAliasPreference,
  PipelineInputValue,
  MatrixContext,
  ResolvedPipelineExecutionTarget,
  ResolvedPipelinePluginCollectionSnapshot,
  PipelineStatusReason,
  PipelinePackageCapabilityOverlay,
  PipelinePackageBinding,
  PipelineAssetExecutionContext,
} from '@canopy/execution-engine/types/pipeline';
import type { AgentModelConfig } from '@canopy/execution-engine/execution-types';
import type { UsageInitiationSource } from '@canopy/execution-engine/types/observability';
import { setBrandEnv } from '@canopy/execution-engine/brand/env';
import { filterPipelinePackageOverlayForStep } from '@canopy/execution-engine/node/pipelines/package-runtime';
import { recordedLedgerAgentSession } from './pipeline-ledger';
import { isPipelineHostWaitStep, type PipelineStepDrain } from './step-drain';
import {
  createPipelineStepCapacitySlot,
  pipelineStepMemoryEstimate,
  type PipelineCapacityGate,
  type PipelineStepActionFacts,
  type PipelineStepCapacitySlot,
} from './capacity-gate';
import { resolveActionRuntime } from '../action-resolver';

export interface RunJobOptions {
  executionId: string;
  jobId: string;
  pipeline: NormalizedPipeline;
  job: NormalizedJob;
  jobResult: JobResult;
  cwd: string;
  env: Record<string, string>;
  pipelineFileDir?: string;
  pipelineSource?: { cwd: string; filePath: string };
  inlinePipelineResource?: ResourceContextInput['resource'];
  secretEnv?: Record<string, string>;
  launchSecrets: PipelineLaunchSecrets;
  runtime: ExecutionRuntime;
  repoPath?: string;
  executionCheckoutRoot?: string | null;
  scope?: PipelineExecutionScope;
  target?: ResolvedPipelineExecutionTarget;
  modelConfig?: AgentModelConfig;
  depth?: number;
  needs: Record<string, ExpressionNeedsState>;
  inputs: Record<string, PipelineInputValue>;
  canopy?: ExpressionCanopyContext;
  pipelineAssets?: PipelineAssetExecutionContext;
  signal: AbortSignal;
  saveState: () => Promise<void>;
  onStepOutput?: (event: StepOutputEvent) => void;
  onEvent?: (event: ExecutionEvent) => void;
  projectId?: string;
  worktreeId?: string;
  initiationSource?: UsageInitiationSource;
  initiator?: PipelineExecutionInitiator;
  agentOrigin?: PipelineAgentChatAddress;
  botModeOrigins?: StoredBotModeOrigins;
  executionContext?: string;
  childPipelineAuthorizations?: readonly ChildPipelineAuthorization[];
  allowUnverifiedForegroundChildren?: boolean;
  agentTerminalMode?: boolean;
  claudeWorkerStrictMcp?: boolean;
  pipelineId?: string;
  pipelineName?: string;
  resolvedPluginCollections?: Record<
    string,
    ResolvedPipelinePluginCollectionSnapshot
  >;
  modelAliases?: readonly PipelineModelAlias[];
  modelAliasPreferences?: Record<string, PipelineModelAliasPreference>;
  onStatusReason?: (reason: PipelineStatusReason) => void | Promise<void>;
  matrix?: MatrixContext;
  childId?: string;
  pipelinePackageOverlay?: PipelinePackageCapabilityOverlay;
  pipelinePackageBindings?: PipelinePackageBinding[];
  pipelinePackageLogicalJobId?: string;
  stepDrain?: PipelineStepDrain;
  capacity?: {
    readonly gate: PipelineCapacityGate;
    readonly keepChatReserve: boolean;
  };
  afterStep?: (stepId: string) => Promise<string | null>;
}

function retriedLedgerAgentSession(
  jobResult: JobResult,
  stepId: string,
): { ledgerPredecessorAgentSessionId?: string } {
  const history = jobResult.retry_history ?? [];
  const previous = recordedLedgerAgentSession(
    history[history.length - 1]?.steps[stepId],
  );
  return previous === undefined
    ? {}
    : { ledgerPredecessorAgentSessionId: previous };
}

function stepActionFacts(
  options: RunJobOptions,
  step: NormalizedJob['steps'][number],
): PipelineStepActionFacts | undefined {
  if (!step.uses || step.uses === 'builtin/run-pipeline') return undefined;
  try {
    const action = resolveActionRuntime(
      step.uses,
      options.runtime,
      options.repoPath,
      options.pipelinePackageOverlay,
    );
    if (!action) return undefined;
    return {
      runsUsing: action.definition.runs.using,
      ...(action.definition.log_format_hint === undefined
        ? {}
        : { logFormatHint: action.definition.log_format_hint }),
    };
  } catch {
    return undefined;
  }
}

async function stepsBeforeRepeat(
  options: RunJobOptions,
  step: NormalizedJob['steps'][number],
  attempt: number,
): Promise<readonly EarlierStep[] | undefined> {
  if (!step.uses) return undefined;
  try {
    await access(
      getStepLogFilePath(
        options.runtime,
        options.executionId,
        options.jobId,
        step.id,
        attempt,
        options.jobResult.iteration_count ?? FIRST_JOB_ITERATION,
        0,
        options.childId,
      ),
    );
  } catch {
    return undefined;
  }
  return options.job.steps
    .slice(0, options.job.steps.indexOf(step))
    .map(({ id }) => ({
      actionPath: id,
      failed: options.jobResult.steps[id]?.outcome === 'failure',
    }));
}

class StepValuesError extends Error {}

function fillStep(
  step: NormalizedStep,
  context: ExpressionContext,
): NormalizedStep {
  try {
    return interpolateNormalizedStep(step, context);
  } catch (error) {
    throw new StepValuesError(String(error));
  }
}

function createFailedStepResult(
  error: string,
  before?: StepResult,
): StepResult {
  const now = new Date().toISOString();
  return {
    status: 'failure',
    conclusion: 'failure',
    outcome: 'failure',
    outputs: {},
    dynamic_env: {},
    started_at: now,
    completed_at: now,
    error,
    ...(before?.child_execution_id !== undefined && {
      child_execution_id: before.child_execution_id,
    }),
  };
}

export function failJobValues(
  job: Pick<NormalizedJob, 'steps' | 'continue_on_error'>,
  jobResult: JobResult,
  error: unknown,
): void {
  const next = job.steps.find(({ id }) => !isStepTerminal(jobResult.steps[id]));
  if (next)
    jobResult.steps[next.id] = createFailedStepResult(
      String(error),
      jobResult.steps[next.id],
    );
  jobResult.status = 'failure';
  jobResult.outcome = 'failure';
  jobResult.conclusion = job.continue_on_error ? 'success' : 'failure';
  jobResult.completed_at = new Date().toISOString();
  jobResult.started_at ??= jobResult.completed_at;
}

function createSkippedStepResult(): StepResult {
  return {
    status: 'skipped',
    conclusion: 'skipped',
    outcome: 'skipped',
    outputs: {},
    dynamic_env: {},
    completed_at: new Date().toISOString(),
  };
}

function createCancelledStepResult(before: StepResult | undefined): StepResult {
  return keepStoppedChild(
    keepActionProgress(
      {
        status: 'cancelled',
        conclusion: 'cancelled',
        outcome: 'cancelled',
        outputs: {},
        dynamic_env: {},
        completed_at: new Date().toISOString(),
      },
      before,
    ),
    before,
  );
}

function awaitsLocalChild(
  step: NormalizedStep,
  runtime: ExecutionRuntime,
): boolean {
  return (
    step.uses === 'builtin/run-pipeline' && !runsElsewhere({ runtime, step })
  );
}

function buildJobContext(
  retryCount: number,
  maxRetries: number,
): ExpressionJobState {
  return {
    is_retry: retryCount > 0,
    retry_count: retryCount,
    max_retries: maxRetries,
  };
}

function buildRetryEnvVars(
  jobContext: ExpressionJobState,
  currentIteration: number,
  maxIterations: number,
): Record<string, string> {
  const effectiveIteration =
    Number.isFinite(currentIteration) && currentIteration > 0
      ? currentIteration
      : 1;
  const effectiveMaxIterations =
    Number.isFinite(maxIterations) && maxIterations > 0 ? maxIterations : 1;
  const env: Record<string, string> = {};
  setBrandEnv(env, 'JOB_IS_RETRY', jobContext.is_retry ? 'true' : 'false');
  setBrandEnv(env, 'JOB_RETRY_COUNT', String(jobContext.retry_count));
  setBrandEnv(env, 'JOB_MAX_RETRIES', String(jobContext.max_retries));
  setBrandEnv(env, 'JOB_ITERATION', String(effectiveIteration));
  setBrandEnv(env, 'JOB_MAX_ITERATIONS', String(effectiveMaxIterations));
  return env;
}

function resetJobForRetry(job: NormalizedJob, jobResult: JobResult): void {
  jobResult.status = 'pending';
  jobResult.outcome = undefined;
  jobResult.conclusion = undefined;
  jobResult.completed_at = undefined;
  jobResult.outputs = {};
  jobResult.report_outputs = undefined;
  jobResult.iteration_count = FIRST_JOB_ITERATION;
  jobResult.iteration_history = undefined;
  jobResult.steps = Object.fromEntries(
    job.steps.map((step) => [step.id, createPendingStep()]),
  );
}

function resetJobForRestart(job: NormalizedJob, jobResult: JobResult): void {
  jobResult.status = 'pending';
  jobResult.outcome = undefined;
  jobResult.conclusion = undefined;
  jobResult.completed_at = undefined;
  jobResult.outputs = {};
  jobResult.report_outputs = undefined;
  jobResult.steps = Object.fromEntries(
    job.steps.map((step) => [step.id, createPendingStep()]),
  );
}

function buildStepFunctions(
  steps: Record<string, { outcome?: string; conclusion?: string }>,
  signal: AbortSignal,
): {
  success: () => boolean;
  failure: () => boolean;
  cancelled: () => boolean;
  always: () => boolean;
} {
  return {
    success: () =>
      Object.values(steps).every(
        (step) => step.outcome !== 'failure' && step.conclusion !== 'cancelled',
      ),
    failure: () =>
      Object.values(steps).some((step) => step.outcome === 'failure'),
    cancelled: () =>
      signal.aborted ||
      Object.values(steps).some((step) => step.conclusion === 'cancelled'),
    always: () => true,
  };
}

function finalizeJobResult(
  job: NormalizedJob,
  jobResult: JobResult,
  stepStates: Record<
    string,
    { outputs: Record<string, string>; outcome?: string; conclusion?: string }
  >,
  env: Record<string, string>,
  needs: Record<string, ExpressionNeedsState>,
  inputs: Record<string, PipelineInputValue>,
  jobContext: ExpressionJobState,
  canopy?: ExpressionCanopyContext,
  matrix?: MatrixContext,
  assets?: ExpressionAssetsContext,
): void {
  let hasFailure = Object.values(stepStates).some(
    (step) => step.outcome === 'failure',
  );
  try {
    jobResult.outputs = Object.fromEntries(
      Object.entries(job.outputs ?? {}).map(([name, expression]) => [
        name,
        interpolateKeptText(
          expression,
          buildExpressionContext({
            env,
            inputs,
            steps: stepStates,
            needs,
            job: jobContext,
            canopy,
            matrix,
            assets,
          }),
        ),
      ]),
    );
  } catch (error) {
    jobResult.outputs = {};
    const last = job.steps[job.steps.length - 1];
    if (!hasFailure && last)
      jobResult.steps[last.id] = {
        ...(jobResult.steps[last.id] ?? createPendingStep()),
        status: 'failure',
        conclusion: 'failure',
        outcome: 'failure',
        error: String(error),
      };
    hasFailure = true;
  }

  const isFinalAttempt = jobContext.retry_count >= jobContext.max_retries;
  jobResult.outcome = hasFailure ? 'failure' : 'success';
  jobResult.conclusion =
    hasFailure && job.continue_on_error && isFinalAttempt
      ? 'success'
      : jobResult.outcome;
  jobResult.status = jobResult.outcome;
  jobResult.completed_at = new Date().toISOString();
}

async function executeJobAttempt(
  options: RunJobOptions,
  jobContext: ExpressionJobState,
  attempt: number,
  iterationStartedAt: string,
): Promise<JobResult> {
  const retryEnv = buildRetryEnvVars(
    jobContext,
    options.jobResult.iteration_count ?? FIRST_JOB_ITERATION,
    options.job.max_iterations ?? 1,
  );
  const pipelineInputEnv = inputsToEnv(options.inputs);
  const rehydrated = rehydrateJobContext(options.job, options.jobResult);
  const stepStates = rehydrated.steps;
  const accumulatedDynamicEnv = { ...rehydrated.dynamicEnv };

  const cancelRemainingSteps = async (): Promise<JobResult> => {
    for (const remainingStep of options.job.steps) {
      if (!isStepTerminal(options.jobResult.steps[remainingStep.id])) {
        options.jobResult.steps[remainingStep.id] = createCancelledStepResult(
          options.jobResult.steps[remainingStep.id],
        );
      }
    }
    options.jobResult.status = 'cancelled';
    options.jobResult.outcome = 'cancelled';
    options.jobResult.conclusion = 'cancelled';
    options.jobResult.completed_at = new Date().toISOString();
    await options.saveState();
    return options.jobResult;
  };

  for (const step of options.job.steps) {
    let leaveDrain = isStepTerminal(options.jobResult.steps[step.id])
      ? undefined
      : await options.stepDrain?.admit(
          options.signal,
          isPipelineHostWaitStep(step),
        );
    if (options.signal.aborted) {
      leaveDrain?.();
      return cancelRemainingSteps();
    }

    const existingStep = options.jobResult.steps[step.id];
    if (isStepTerminal(existingStep)) {
      continue;
    }
    const recoveryCheckpoint = existingStep?.agent_recovery;
    const recoveryNumber = recoveryCheckpoint
      ? (existingStep.recovery_count ?? recoveryCheckpoint.recovery_count)
      : 0;

    const expressionEnv = cascadeEnv(
      options.env,
      retryEnv,
      accumulatedDynamicEnv,
    );
    const expressionContext = buildExpressionContext({
      env: expressionEnv,
      inputs: options.inputs,
      steps: stepStates,
      needs: options.needs,
      job: jobContext,
      canopy: options.canopy,
      matrix: options.matrix,
      assets: buildExpressionAssets(options.pipelineAssets?.asset_paths),
    });
    const shouldRun = evaluateCondition(
      step.if,
      expressionContext,
      buildStepFunctions(stepStates, options.signal),
    );

    if (!shouldRun) {
      leaveDrain?.();
      options.jobResult.steps[step.id] = createSkippedStepResult();
      stepStates[step.id] = {
        outputs: {},
        outcome: 'skipped',
        conclusion: 'skipped',
      };
      await options.saveState();
      continue;
    }

    let capacitySlot: PipelineStepCapacitySlot | undefined;
    const estimateBytes = options.capacity
      ? pipelineStepMemoryEstimate(step, stepActionFacts(options, step))
      : 0;
    if (options.capacity && estimateBytes > 0) {
      const hostWait = isPipelineHostWaitStep(step);
      const { gate, keepChatReserve } = options.capacity;
      const request = { estimateBytes, keepChatReserve };
      leaveDrain?.();
      leaveDrain = undefined;
      while (!options.signal.aborted) {
        const leaveWait = options.stepDrain?.wait();
        const admitted = await gate.admit(options.signal, request, () => {
          options.jobResult.steps[step.id] = {
            ...(options.jobResult.steps[step.id] ?? createPendingStep()),
            status: 'waiting_for_capacity',
          };
          options.jobResult.status = 'waiting_for_capacity';
          void options.saveState().catch(() => undefined);
        });
        leaveWait?.();
        if (!admitted) break;
        if (!options.stepDrain?.isDraining()) {
          capacitySlot = createPipelineStepCapacitySlot(
            gate,
            options.signal,
            request,
            admitted,
          );
          leaveDrain = await options.stepDrain?.admit(options.signal, hostWait);
          break;
        }
        admitted.release();
        const leaveHeld = await options.stepDrain.admit(
          options.signal,
          hostWait,
        );
        if (options.signal.aborted) {
          leaveDrain = leaveHeld;
          break;
        }
        leaveHeld();
      }
      const heldStep = options.jobResult.steps[step.id];
      if (heldStep?.status === 'waiting_for_capacity')
        options.jobResult.steps[step.id] = { ...heldStep, status: 'pending' };
      if (options.jobResult.status === 'waiting_for_capacity')
        options.jobResult.status = 'running';
      if (options.signal.aborted) {
        leaveDrain?.();
        capacitySlot?.leave();
        return cancelRemainingSteps();
      }
    }
    const leaveStep = (): void => {
      leaveDrain?.();
      capacitySlot?.leave();
    };

    let stepResult: StepResult;
    let savesNormalMode = false;
    try {
      const interpolatedStep = fillStep(step, expressionContext);
      let resolvedStep = interpolatedStep;
      if (recoveryCheckpoint?.strategy === 'continue_session') {
        const sessionId = recoveryCheckpoint.session_id;
        if (!sessionId) {
          throw new Error(
            `Agent recovery checkpoint for "${options.jobId}.${step.id}" is missing its provider session ID`,
          );
        }
        resolvedStep = {
          ...interpolatedStep,
          uses: 'builtin/agent-resume',
          run: undefined,
          with: {
            ...(interpolatedStep.with ?? {}),
            session_id: sessionId,
            prompt: 'Continue',
            prompt_file: '',
          },
        };
      }
      const logFile = getStepLogFilePath(
        options.runtime,
        options.executionId,
        options.jobId,
        step.id,
        attempt,
        options.jobResult.iteration_count ?? FIRST_JOB_ITERATION,
        recoveryNumber,
        options.childId,
      );

      const resumedLedgerAgentSession = recoveryCheckpoint
        ? recordedLedgerAgentSession(existingStep)
        : undefined;
      savesNormalMode =
        resolvedStep.uses !== undefined &&
        options.agentTerminalMode !== true &&
        (recoveryCheckpoint === undefined ||
          existingStep.agentTerminalMode === false);
      options.jobResult.steps[step.id] = {
        status: 'running',
        outputs: {},
        dynamic_env: {},
        started_at: new Date().toISOString(),
        log_file: logFile,
        resolved_run: resolvedStep.run,
        ...(savesNormalMode && { agentTerminalMode: false }),
        ...(recoveryCheckpoint
          ? {
              agent_recovery: recoveryCheckpoint,
              agent_recovery_history: existingStep.agent_recovery_history,
              recovery_count: recoveryNumber,
              ...(resumedLedgerAgentSession
                ? { ledger_agent_session_id: resumedLedgerAgentSession }
                : {}),
            }
          : {}),
        child_execution_id: existingStep?.child_execution_id,
        ...(existingStep?.child_execution_id === undefined &&
          awaitsLocalChild(resolvedStep, options.runtime) && {
            child_start_pending: true as const,
          }),
        selected_child_reason_ids: existingStep?.selected_child_reason_ids,
        child_pause_responses: existingStep?.child_pause_responses,
        action_progress: existingStep?.action_progress,
      };
      await options.saveState();

      stepResult = await runStep({
        executionId: options.executionId,
        jobId: options.jobId,
        jobName: options.job.name ?? options.jobId,
        step: resolvedStep,
        readChildInput: childStepInputReader(step, expressionContext),
        cwd: options.cwd,
        env: cascadeEnv(
          options.env,
          pipelineInputEnv,
          retryEnv,
          accumulatedDynamicEnv,
          resolvedStep.env,
        ),
        pipelineFileDir: options.pipelineFileDir,
        ...(options.pipelineSource
          ? { pipelineSource: options.pipelineSource }
          : {}),
        ...(options.inlinePipelineResource
          ? { inlinePipelineResource: options.inlinePipelineResource }
          : {}),
        secretEnv: options.secretEnv,
        launchSecrets: options.launchSecrets,
        runtime: options.runtime,
        repoPath: options.repoPath,
        executionCheckoutRoot: options.executionCheckoutRoot,
        scope: options.scope,
        target: options.target,
        modelConfig: options.modelConfig,
        signal: options.signal,
        depth: options.depth,
        attempt,
        iteration: options.jobResult.iteration_count ?? FIRST_JOB_ITERATION,
        recovery: recoveryNumber,
        recoveryCheckpoint,
        logicalJobId: options.pipelinePackageLogicalJobId ?? options.jobId,
        ...(resumedLedgerAgentSession
          ? { ledgerAgentSessionId: resumedLedgerAgentSession }
          : {}),
        ...(recoveryCheckpoint === undefined &&
        (options.jobResult.iteration_count ?? FIRST_JOB_ITERATION) ===
          FIRST_JOB_ITERATION
          ? retriedLedgerAgentSession(options.jobResult, step.id)
          : {}),
        childId: options.childId,
        resumeChildExecutionId: existingStep?.child_execution_id,
        resumeChildReasonIds: existingStep?.selected_child_reason_ids,
        resumeChildPauseResponses: existingStep?.child_pause_responses,
        actionProgress: existingStep?.action_progress,
        earlierSteps: await stepsBeforeRepeat(options, step, attempt),
        jobContext,
        canopy: options.canopy,
        pipelineAssets: options.pipelineAssets,
        onStepOutput: options.onStepOutput,
        onEvent: options.onEvent,
        projectId: options.projectId,
        worktreeId: options.worktreeId,
        initiationSource: options.initiationSource,
        initiator: options.initiator,
        agentOrigin: options.agentOrigin,
        botModeOrigins: options.botModeOrigins,
        ...(options.childPipelineAuthorizations === undefined
          ? {}
          : {
              childPipelineAuthorizations: options.childPipelineAuthorizations,
            }),
        ...(options.allowUnverifiedForegroundChildren
          ? { allowUnverifiedForegroundChildren: true }
          : {}),
        ...(options.executionContext === undefined
          ? {}
          : { executionContext: options.executionContext }),
        agentTerminalMode: options.agentTerminalMode,
        claudeWorkerStrictMcp: options.claudeWorkerStrictMcp,
        pipelineId: options.pipelineId,
        pipelineName: options.pipelineName,
        resolvedPluginCollections: options.resolvedPluginCollections,
        modelAliases: options.modelAliases,
        modelAliasPreferences: options.modelAliasPreferences,
        onStepPostProcess: options.runtime.onStepPostProcess,
        ...(capacitySlot
          ? { capacitySlot, onProcessStart: capacitySlot.started }
          : {}),
        onLogMetadataResolved: async (
          metadata: StepLogMetadata,
        ): Promise<void> => {
          Object.assign(options.jobResult.steps[step.id], metadata);
          await options.saveState();
        },
        onRunningStepPatch: async (patchStepId, patch): Promise<void> => {
          Object.assign(options.jobResult.steps[patchStepId], patch);
          await options.saveState();
        },
        ...(options.pipelinePackageOverlay
          ? {
              pipelinePackageOverlay: options.pipelinePackageBindings
                ? filterPipelinePackageOverlayForStep(
                    options.pipelinePackageOverlay,
                    options.pipelinePackageBindings,
                    options.pipelinePackageLogicalJobId ?? options.jobId,
                    step.id,
                  )
                : options.pipelinePackageOverlay,
            }
          : {}),
      });
      stepResult = keepStoppedChild(
        keepActionProgress(stepResult, options.jobResult.steps[step.id]),
        options.jobResult.steps[step.id],
      );
    } catch (error) {
      if (!(error instanceof StepValuesError)) throw error;
      stepResult = createFailedStepResult(error.message, existingStep);
    } finally {
      leaveStep();
    }

    const refusal = (await options.afterStep?.(step.id)) ?? null;
    if (refusal !== null) {
      stepResult = {
        ...stepResult,
        status: 'failure',
        conclusion: 'failure',
        outcome: 'failure',
        error: refusal,
      };
    }
    if (recoveryCheckpoint) {
      const recoveryTranscriptFile = stepResult.outputs.transcript_file;
      if (
        stepResult.status === 'success' &&
        recoveryCheckpoint.transcript_file &&
        typeof recoveryTranscriptFile === 'string'
      ) {
        try {
          const [beforeRecovery, recovered] = await Promise.all([
            readFile(recoveryCheckpoint.transcript_file, 'utf8'),
            readFile(recoveryTranscriptFile, 'utf8'),
          ]);
          const combinedTranscriptFile = path.join(
            path.dirname(recoveryTranscriptFile),
            `${path.basename(recoveryTranscriptFile, path.extname(recoveryTranscriptFile))}--combined.jsonl`,
          );
          await writeFile(
            combinedTranscriptFile,
            `${beforeRecovery.trimEnd()}\n${recovered.trimStart()}`,
            'utf8',
          );
          stepResult.outputs = {
            ...stepResult.outputs,
            transcript_file: combinedTranscriptFile,
          };
        } catch {}
      }
      const history = [...(existingStep.agent_recovery_history ?? [])];
      const activeAttempt = history[history.length - 1];
      if (activeAttempt?.status === 'running') {
        activeAttempt.completed_at = new Date().toISOString();
        activeAttempt.log_file = stepResult.log_file;
        activeAttempt.status =
          stepResult.status === 'paused'
            ? 'paused'
            : stepResult.status === 'success'
              ? 'success'
              : stepResult.status === 'cancelled'
                ? 'cancelled'
                : 'failure';
      }
      stepResult.agent_recovery_history = history;
      stepResult.recovery_count = recoveryNumber;
      if (stepResult.status === 'paused' && stepResult.agent_recovery) {
        stepResult.agent_recovery.recovery_count = recoveryNumber;
      } else {
        delete stepResult.agent_recovery;
      }
    }

    if (
      stepResult.status === 'paused' &&
      stepResult.agent_recovery &&
      stepResult.pause_reason
    ) {
      if (savesNormalMode) stepResult.agentTerminalMode = false;
      options.jobResult.steps[step.id] = stepResult;
      options.jobResult.status = 'paused';
      options.jobResult.completed_at = undefined;
      options.jobResult.outcome = undefined;
      options.jobResult.conclusion = undefined;
      await options.onStatusReason?.(stepResult.pause_reason);
      await options.saveState();
      return options.jobResult;
    }
    if (stepResult.status === 'paused' && stepResult.pause_reasons?.length) {
      options.jobResult.steps[step.id] = stepResult;
      options.jobResult.status = 'paused';
      options.jobResult.completed_at = undefined;
      options.jobResult.outcome = undefined;
      options.jobResult.conclusion = undefined;
      for (const reason of stepResult.pause_reasons) {
        await options.onStatusReason?.(reason);
      }
      await options.saveState();
      return options.jobResult;
    }

    if (
      stepResult.outcome === 'failure' &&
      step.continue_on_error &&
      refusal === null
    ) {
      stepResult.status = 'success';
      stepResult.conclusion = 'success';
    }

    options.jobResult.steps[step.id] = stepResult;
    const reportOutputs = extractReportOutputs(stepResult.outputs);
    if (reportOutputs) {
      stepResult.outputs = sanitizeReportOutputKeys(stepResult.outputs);
      stepResult.report_outputs = reportOutputs;
      options.jobResult.steps[step.id] = stepResult;
      options.jobResult.report_outputs = {
        ...options.jobResult.report_outputs,
        ...reportOutputs,
      };
    }
    stepStates[step.id] = {
      outputs: stepResult.outputs,
      outcome: stepResult.outcome,
      conclusion: stepResult.conclusion,
    };
    Object.assign(accumulatedDynamicEnv, stepResult.dynamic_env);

    if (
      stepResult.conclusion === 'success' &&
      stepRequestedPause(stepResult.outputs)
    ) {
      const inputRequestResult = extractInputRequest(stepResult.outputs);
      const sanitizedOutputs = sanitizePauseControlOutputKeys(
        stepResult.outputs,
      );
      stepResult.outputs = sanitizedOutputs;
      if (inputRequestResult && 'error' in inputRequestResult) {
        stepResult.status = 'failure';
        stepResult.conclusion = 'failure';
        stepResult.outcome = 'failure';
        stepResult.error = inputRequestResult.error;
        delete stepResult.input_request;
        options.jobResult.steps[step.id] = stepResult;
        stepStates[step.id] = {
          outputs: sanitizedOutputs,
          outcome: stepResult.outcome,
          conclusion: stepResult.conclusion,
        };
      } else {
        stepResult.pause_requested = true;
        if (inputRequestResult) {
          stepResult.input_request = inputRequestResult.request;
        } else {
          delete stepResult.input_request;
        }
        options.jobResult.steps[step.id] = stepResult;
        stepStates[step.id] = {
          outputs: sanitizedOutputs,
          outcome: stepResult.outcome,
          conclusion: stepResult.conclusion,
        };
        options.jobResult.status = 'paused';
        options.jobResult.completed_at = undefined;
        options.jobResult.outcome = undefined;
        options.jobResult.conclusion = undefined;
        await options.onStatusReason?.({
          id: randomUUID(),
          kind: inputRequestResult ? 'input_required' : 'action_paused',
          code: inputRequestResult
            ? 'input_requested'
            : 'action_requested_pause',
          detected_at: new Date().toISOString(),
          source: {
            job_id: options.jobId,
            step_id: step.id,
            attempt,
            iteration: options.jobResult.iteration_count ?? FIRST_JOB_ITERATION,
          },
        });
        await options.saveState();
        return options.jobResult;
      }
    }

    if (
      stepResult.conclusion === 'success' &&
      stepRequestedRestart(stepResult.outputs)
    ) {
      const sanitizedOutputs = sanitizeRestartOutputKeys(stepResult.outputs);
      stepResult.outputs = sanitizedOutputs;
      options.jobResult.steps[step.id] = stepResult;
      stepStates[step.id] = {
        outputs: sanitizedOutputs,
        outcome: stepResult.outcome,
        conclusion: stepResult.conclusion,
      };

      const iteration =
        options.jobResult.iteration_count ?? FIRST_JOB_ITERATION;
      const maxIterations = options.job.max_iterations ?? 1;
      if (iteration >= maxIterations) {
        await options.saveState();
        continue;
      }

      const iterationCompletedAt = new Date().toISOString();
      options.jobResult.iteration_history ??= [];
      options.jobResult.iteration_history.push(
        snapshotIterationAttempt(
          options.jobResult,
          iteration,
          iterationStartedAt,
          iterationCompletedAt,
        ),
      );
      options.jobResult.iteration_count = iteration + 1;
      options.jobResult.status = 'restarting';
      options.jobResult.completed_at = undefined;
      options.jobResult.outcome = undefined;
      options.jobResult.conclusion = undefined;
      await options.saveState();
      return options.jobResult;
    }

    await options.saveState();

    if (stepResult.conclusion === 'cancelled') {
      for (const remainingStep of options.job.steps) {
        if (!isStepTerminal(options.jobResult.steps[remainingStep.id])) {
          options.jobResult.steps[remainingStep.id] = createCancelledStepResult(
            options.jobResult.steps[remainingStep.id],
          );
        }
      }
      options.jobResult.status = 'cancelled';
      options.jobResult.outcome = 'cancelled';
      options.jobResult.conclusion = 'cancelled';
      options.jobResult.completed_at = new Date().toISOString();
      await options.saveState();
      return options.jobResult;
    }

    if (
      stepResult.outcome === 'failure' &&
      (!step.continue_on_error || refusal !== null)
    ) {
      finalizeJobResult(
        options.job,
        options.jobResult,
        stepStates,
        cascadeEnv(options.env, retryEnv, accumulatedDynamicEnv),
        options.needs,
        options.inputs,
        jobContext,
        options.canopy,
        options.matrix,
        buildExpressionAssets(options.pipelineAssets?.asset_paths),
      );
      await options.saveState();
      return options.jobResult;
    }
  }

  finalizeJobResult(
    options.job,
    options.jobResult,
    stepStates,
    cascadeEnv(options.env, retryEnv, accumulatedDynamicEnv),
    options.needs,
    options.inputs,
    jobContext,
    options.canopy,
    options.matrix,
    buildExpressionAssets(options.pipelineAssets?.asset_paths),
  );
  await options.saveState();
  return options.jobResult;
}

export async function runJob(options: RunJobOptions): Promise<JobResult> {
  const maxRetries = options.job.max_retries ?? 0;
  const retryHistory = [...(options.jobResult.retry_history ?? [])];
  let attempt = Math.max(
    options.jobResult.retry_count ?? 0,
    retryHistory.length,
  );
  if (
    options.jobResult.iteration_count === undefined ||
    options.jobResult.iteration_count < FIRST_JOB_ITERATION
  ) {
    options.jobResult.iteration_count = FIRST_JOB_ITERATION;
  }
  const finalAttempt = Math.max(maxRetries, attempt);

  options.jobResult.started_at ??= new Date().toISOString();

  let attemptStartedAt: string | undefined;

  for (; attempt <= finalAttempt; attempt += 1) {
    attemptStartedAt ??= new Date().toISOString();
    const iterationStartedAt = new Date().toISOString();
    const jobContext = buildJobContext(attempt, maxRetries);
    options.jobResult.retry_count = attempt;
    options.jobResult.retry_history = retryHistory;
    options.jobResult.status = 'running';
    options.jobResult.completed_at = undefined;
    await options.saveState();

    const result = await executeJobAttempt(
      options,
      jobContext,
      attempt,
      iterationStartedAt,
    );

    if (result.status === 'paused') {
      return result;
    }

    if (result.status === 'restarting') {
      resetJobForRestart(options.job, result);
      result.retry_count = attempt;
      result.retry_history = retryHistory;
      await options.saveState();
      attempt -= 1;
      continue;
    }

    if (result.conclusion !== 'failure' || attempt === finalAttempt) {
      return result;
    }

    retryHistory.push(snapshotRetryAttempt(result, attempt, attemptStartedAt));
    resetJobForRetry(options.job, result);
    result.retry_count = attempt + 1;
    result.retry_history = retryHistory;
    attemptStartedAt = undefined;
    await options.saveState();
  }

  return options.jobResult;
}
