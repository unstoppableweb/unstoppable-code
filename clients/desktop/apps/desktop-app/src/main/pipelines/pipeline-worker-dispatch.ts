import {
  assertScheduleLaunchAllowed,
  assertWorkflowRunNotHeldByRollback,
  isWorkflowRunHeldNow,
  SCHEDULE_FAIL_CLOSED_RUN_MESSAGE,
  whenRollbackDisabledLoaded,
} from '../automations/schedule-fail-closed-hold';
import type {
  ExecutionSecretAudience,
  ExecutionSecretGrantHandle,
} from '@canopy/core-runtime/node/execution-secrets';
import {
  canopyCancelledError,
  CanopyOperationError,
} from '@canopy/core-runtime/runtime/errors';
import { getDesktopExecutionSecrets } from '../execution-secrets/owner';
import { getResourceMonitorService } from '../resource-monitor';
import { buildPipelineSecretBindings } from '../execution-secrets/bindings';
import { guardStoredBotPath } from '../bots/bot-entry-guard';
import {
  assertNotSplitLocked,
  holdSplitStartsForWorkflowControl,
} from '../services/split-lock-service';
import { authorizePipelineReplay } from './pipeline-replay-authorization';
import {
  pipelineRunTarget,
  resolvePipelineDaemonRoute,
} from './daemon-pipeline-route-context';
import {
  recordDaemonRoute,
  workflowLimitOf,
  type DaemonRouteReason,
} from '../canopy-runtime/daemon-route-telemetry';
import type {
  DaemonPipelineControlCarry,
  DaemonPipelineLaunch,
  PipelineDaemonRouteGateway,
} from './daemon-pipeline-route';
import type { DaemonControlAppReason } from './daemon-pipeline-worker-control';
import {
  DAEMON_NO_APP_RUN_LOST_MESSAGE,
  DAEMON_NO_APP_RUN_APP_ONLY_MESSAGE,
  DAEMON_PIPELINE_CONTROL_REFUSED_MESSAGE,
  getDaemonPipelineExecutionHandle,
} from './daemon-pipeline-execution';
import { getActiveExecutionHandle } from './pipeline-execution-registry';
import { randomUUID } from 'node:crypto';
import { admitsDaemonCommitPreference } from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import { hasNoAppRunRecord } from '@canopy/core-runtime/node/pipeline/no-app-run-record';
import { resolveReplayLocation } from '@canopy/execution-engine/node/pipelines/executor/replay-location';
import {
  CORE_PIPELINE_CONTROL_KIND,
  type PipelineControlRequest,
} from '@canopy/core-runtime/node/pipeline';
import {
  CORE_INITIATED_WORK_RUN_KIND,
  OPERATION_GRANTS,
  pipelineSandboxErrorCodeFromWorker,
  type CanopyCallerDescriptor,
  type CoreOperationListParams,
  type OperationRecord,
  WORKER_PIPELINE_INITIATION_SOURCES,
  WORKER_PIPELINE_SWEEP_MAX,
  type ExecutionSecretBinding,
  type OperationOrigin,
  type WorkerPipelineExecutionStartParams,
} from '@canopy/protocol/canopy-core';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { routeOperationList } from '../lib/daemon-operation-list-route';
import {
  LOCAL_PIPELINE_PRINCIPAL,
  pipelineExecutionOwnerOf,
} from './pipeline-operation-owner';
import { hasRemoteCommandReceipt } from './remote-command-receipt';
import {
  hasActiveExecution,
  notifyExecutionSlotFreed,
} from './pipeline-execution-registry';
import type { SavedRunKeptReason } from './daemon-pipeline-relaunch';
import { loadExecutionClaim } from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import type {
  ExecutionHandle,
  ExecutionOptions,
  ExecutionRuntime,
} from '@canopy/execution-engine/node/pipelines/executor';
import type {
  ExecutionState,
  Pipeline,
} from '@canopy/execution-engine/types/pipeline';
import {
  getDesktopCanopyRuntime,
  peekDesktopCanopyRuntime,
} from '../canopy-runtime/desktop-runtime-access';
import {
  attachPipelineHandle,
  cancelledUnstartedExecution,
  clearPipelineCancelsForControl,
  definitionSourceOf,
  holdUnsentPipelineStart,
  stagePipelineLaunch,
  holdPipelineCancelAsked,
  pipelineCancelMark,
  readPipelineCancelCapture,
  readStoredPipelineExecution,
  stagePipelineControl,
  stopUnsentPipelineStart,
  takePipelineRecoveryCapture,
  type PipelineControlLaunch,
  type PipelineControlSettlement,
} from './pipeline-worker-host';

const LOCAL_PRINCIPAL = LOCAL_PIPELINE_PRINCIPAL;
function initiationSourceOf(
  options: ExecutionOptions,
): WorkerPipelineExecutionStartParams['initiationSource'] {
  return (
    WORKER_PIPELINE_INITIATION_SOURCES.find(
      (candidate) => candidate === options.initiationSource,
    ) ?? 'unknown'
  );
}

function originOf(options: ExecutionOptions): OperationOrigin {
  const source = options.initiationSource;
  return source === 'hook' || source === 'automation'
    ? { kind: source, sourceId: options.pipelineId }
    : { kind: 'client', sourceId: LOCAL_PRINCIPAL };
}

const RETRY_RUN_READER = {
  principalId: 'desktop-pipeline-transient-retry',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [OPERATION_GRANTS.read],
} as const satisfies CanopyCallerDescriptor;

async function listOperations(
  params: CoreOperationListParams,
): Promise<OperationRecord[]> {
  const page =
    (await routeOperationList(params)) ??
    (await getDesktopCanopyRuntime().query('core.operation.list', params, {
      caller: RETRY_RUN_READER,
    }));
  return page.items;
}

export async function listPipelineExecutionInitiatedRuns(
  executionId: string,
): Promise<OperationRecord[]> {
  return listOperations({
    scope: { executionId },
    kinds: [CORE_INITIATED_WORK_RUN_KIND],
    pageSize: 50,
  });
}

export async function listPipelineExecutionControls(
  executionId: string,
): Promise<OperationRecord[]> {
  return listOperations({
    scope: { executionId },
    kinds: [CORE_PIPELINE_CONTROL_KIND],
    pageSize: 50,
  });
}

export function followExecutionHandle(handle: ExecutionHandle): void {
  attachPipelineHandle(handle);
  peekDesktopCanopyRuntime()?.pipelineRuns.reattach(handle.id);
}

const preparing = new Map<string, () => ExecutionState>();
const stoppedStarts = new WeakSet<object>();

export function isStoppedPipelineStart(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && stoppedStarts.has(error)
  );
}

export async function startPipelineThroughLocalWorker(
  pipeline: Pipeline,
  options: ExecutionOptions & {
    executionId: string;
    executionContext: string;
    secretBindings: readonly ExecutionSecretBinding[];
  },
): Promise<ExecutionHandle> {
  const { executionId, executionContext, secretBindings } = options;
  const gateway = await resolvePipelineDaemonRoute();
  const route = gateway.selectDaemonPipeline() ? gateway : null;
  type Built = Awaited<ReturnType<typeof gateway.buildDaemonPipelineLaunch>>;
  let built: Built | null = null;
  const stop = holdUnsentPipelineStart(executionId);
  preparing.set(executionId, () =>
    cancelledUnstartedExecution(pipeline, options, executionId),
  );
  try {
    if (route)
      built = await route.buildDaemonPipelineLaunch(
        pipeline,
        options,
        stop.signal,
      );
    if (route && !built?.ok) await route.holdDaemonForAppRun(stop.signal);
    await whenRollbackDisabledLoaded();
  } catch (error) {
    if (!stop.signal.aborted) {
      const limit = workflowLimitOf(error);
      if (limit) recordDaemonRoute('workflows', 'refused', limit);
      throw error;
    }
  } finally {
    preparing.delete(executionId);
    stop.release();
  }
  if (stop.signal.aborted) {
    const stopped = canopyCancelledError();
    stoppedStarts.add(stopped);
    throw stopped;
  }
  if (route && built && !built.ok)
    route.noteDaemonPipelineIneligible(
      built.reason,
      ...(built.limit ? [built.limit] : []),
    );
  assertScheduleLaunchAllowed(
    options.initiator,
    options.pipelinePreferenceLocator?.type === 'file'
      ? undefined
      : options.pipelineId,
  );
  const grant = getDesktopExecutionSecrets().stage(
    { operation: 'worker.pipeline.execution.start', key: executionId },
    secretBindings,
  );
  const staged = stagePipelineLaunch(executionId, {
    pipeline,
    options,
    ...(built?.ok && { daemon: built.launch }),
  });
  let result: Awaited<
    ReturnType<
      ReturnType<typeof getDesktopCanopyRuntime>['pipelineRuns']['start']
    >
  >;
  let capture: ReturnType<typeof staged.take>;
  const runTarget = built?.ok
    ? pipelineRunTarget(options)
    : { workspaceId: options.projectId, worktreeId: options.worktreeId };
  try {
    result = await getDesktopCanopyRuntime().pipelineRuns.start({
      params: {
        executionId,
        ...(secretBindings.length ? { secrets: [...secretBindings] } : {}),
        pipelineId: options.pipelineId,
        definitionSource: definitionSourceOf(options.pipelinePreferenceLocator),
        runScope:
          options.scope ??
          (options.worktreeId !== undefined ? 'worktree' : 'directory'),
        workspaceId: runTarget.workspaceId ?? null,
        worktreeId: runTarget.worktreeId ?? null,
        owner: executionContext,
        initiationSource: initiationSourceOf(options),
      },
      origin: originOf(options),
      owner: pipelineExecutionOwnerOf(executionContext),
    });
  } finally {
    capture = staged.take();
    grant.revoke();
  }
  if (result.status === 'completed' && capture.handle) return capture.handle;
  if (capture.error instanceof Error) throw capture.error;
  if (
    result.status !== 'completed' &&
    result.error &&
    pipelineSandboxErrorCodeFromWorker(result.error.code)
  )
    throw new CanopyOperationError(result.error);
  throw new Error(
    result.status === 'completed'
      ? 'The workflow run could not start.'
      : (result.error?.message ?? 'The workflow run could not start.'),
  );
}

export async function cancelPipelineThroughLocalWorker(
  executionId: string,
): Promise<ExecutionState> {
  let result: Awaited<
    ReturnType<
      ReturnType<typeof getDesktopCanopyRuntime>['pipelineRuns']['cancel']
    >
  >;
  const mark = pipelineCancelMark(executionId);
  const cancelledStart = preparing.get(executionId);
  stopUnsentPipelineStart(executionId);
  if (cancelledStart) return cancelledStart();
  const settleAsked = holdPipelineCancelAsked(executionId);
  try {
    result = await getDesktopCanopyRuntime().pipelineRuns.cancel(
      executionId,
      LOCAL_PRINCIPAL,
    );
  } catch (error) {
    const failed = readPipelineCancelCapture(executionId, mark);
    throw failed.error instanceof Error ? failed.error : error;
  } finally {
    settleAsked();
  }
  const capture = readPipelineCancelCapture(
    executionId,
    result.status === 'completed' ? -1 : mark,
  );
  if (result.status === 'completed' && capture.state) return capture.state;
  if (capture.error instanceof Error) throw capture.error;
  throw new Error(
    result.status === 'completed'
      ? 'The workflow run could not be cancelled.'
      : (result.error?.message ?? 'The workflow run could not be cancelled.'),
  );
}

export async function drainPipelineThroughLocalWorker(
  executionId: string,
): Promise<void> {
  stopUnsentPipelineStart(executionId);
  const result = await getDesktopCanopyRuntime().pipelineRuns.cancel(
    executionId,
    LOCAL_PRINCIPAL,
    'drain',
  );
  if (
    result.status === 'completed' ||
    (result.status === 'failed' &&
      result.error?.code === 'worker.pipeline.executionNotFound')
  )
    return;
  throw new Error(
    result.error?.message ?? 'The workflow run could not be stopped.',
  );
}

export interface PipelineControlBrings {
  readonly remoteCommand?: true;
  readonly observers?: Pick<ExecutionOptions, 'onEvent' | 'onStepOutput'>;
  readonly cwd?: string;
  readonly repoPath?: string;
  readonly inputs?: ExecutionOptions['inputs'];
  readonly inputAnswers?: ExecutionOptions['inputAnswers'];
  readonly env?: Readonly<Record<string, string>>;
  readonly keepsStarter?: true;
}

function countWorkflowControl(
  reason: 'served' | DaemonControlAppReason,
  { outcome }: Pick<PipelineControlSettlement, 'outcome'>,
): void {
  if (outcome !== 'stale_noop') recordDaemonRoute('workflow_controls', reason);
}

type SavedRunReason = DaemonRouteReason<'saved_workflows'>;

function countSavedRunControl(
  reason: SavedRunReason,
  { outcome }: Pick<PipelineControlSettlement, 'outcome'>,
): void {
  if (outcome !== 'stale_noop') recordDaemonRoute('saved_workflows', reason);
}

async function countUnreadControl(
  route: Awaited<ReturnType<typeof resolvePipelineDaemonRoute>>,
  executionsDir: string,
  executionId: string,
  settled: PipelineControlSettlement,
): Promise<void> {
  try {
    if (await route.readDaemonRunMark(executionsDir, executionId))
      countWorkflowControl('state_unreadable', settled);
  } catch {}
}

export async function controlPipelineThroughLocalWorker(
  control: PipelineControlRequest,
  launch: PipelineControlLaunch,
  origin: 'client' | 'automation' | OperationOrigin,
  secretBindings: readonly ExecutionSecretBinding[],
  brings: PipelineControlBrings = {},
): Promise<PipelineControlSettlement> {
  const { executionId, requestId } = control.params;
  if (controlling.has(executionId)) throw new Error(CONTROL_UNDER_WAY);
  controlling.add(executionId);
  let held = true;
  const releaseControl = (): void => {
    if (held) controlling.delete(executionId);
    held = false;
  };
  try {
    const rerun =
      control.operation === 'worker.pipeline.execution.retry' &&
      control.params.newExecutionId !== undefined;
    if (
      control.operation !== 'worker.pipeline.matrixVariant.cancel' &&
      !rerun
    ) {
      const { getAutomationsService } = await import('../automations/service');
      if (!brings.keepsStarter)
        getAutomationsService().noteUnprovenResume(executionId);
      else if (control.operation !== 'worker.pipeline.execution.resume')
        getAutomationsService().noteRunEnded(executionId);
    }
    await clearPipelineCancelsForControl(executionId);
    if (brings.remoteCommand) {
      const acted = await readStoredPipelineExecution(executionId).catch(
        () => null,
      );
      if (acted && hasRemoteCommandReceipt(acted, requestId))
        return { outcome: 'started', state: acted };
    }
    if (getDaemonPipelineExecutionHandle(executionId))
      throw new Error(DAEMON_PIPELINE_CONTROL_REFUSED_MESSAGE);
    const stored = await readStoredPipelineExecution(executionId).catch(
      () => null,
    );
    const [route, { createElectronExecutionRuntime }] = await Promise.all([
      resolvePipelineDaemonRoute(),
      import('./execution-runtime'),
    ]);
    if (stored && route.isExecutedElsewhere(stored))
      throw new Error(DAEMON_PIPELINE_CONTROL_REFUSED_MESSAGE);
    const executionRuntime = createElectronExecutionRuntime();
    const { executionsDir } = executionRuntime;
    const isChild = stored?.parent_execution_id !== undefined;
    const retriesChild =
      isChild && control.operation === 'worker.pipeline.execution.retry';
    const liveChild = stored !== null && isChild && isRunByThisApp(stored);
    const ownMark =
      stored === null || liveChild
        ? null
        : await route.readDaemonRunMark(executionsDir, executionId);
    const mark =
      ownMark ??
      (stored !== null && isChild && !retriesChild && !liveChild
        ? await (
            await import('./daemon-pipeline-child-run')
          ).daemonChildRunMark(stored, executionsDir, route.readDaemonRunMark)
        : null);
    const daemonOnly =
      stored !== null && (await hasNoAppRunRecord(executionsDir, executionId));
    const marked = mark !== null || daemonOnly;
    const handsOver = !marked && stored !== null && !isRunByThisApp(stored);
    if (!marked && !handsOver) releaseControl();
    if (marked && !route.selectDaemonPipelineControl())
      throw route.daemonPipelineUnavailable('latched');
    const { keepsStarter: _vouched, ...broughtByApp } = brings;
    void _vouched;
    if (daemonOnly && !rerun && Object.keys(broughtByApp).length > 0)
      throw new Error(DAEMON_NO_APP_RUN_APP_ONLY_MESSAGE);
    const heldRunId = stored?.pipeline_id;
    const heldRunInitiator = stored?.initiator;
    const assertNotHeld = (): Promise<void> =>
      assertWorkflowRunNotHeldByRollback(heldRunId, heldRunInitiator);
    const admitted =
      (inner: PipelineControlLaunch): PipelineControlLaunch =>
      async (dispatched, signal, secrets) => {
        if (dispatched.operation !== 'worker.pipeline.matrixVariant.cancel')
          await assertNotHeld();
        return inner(dispatched, signal, secrets);
      };
    let mainReason: DaemonControlAppReason = 'run_not_held';
    const launchInMain: PipelineControlLaunch = async (...args) => {
      const settled = await launch(...args);
      countWorkflowControl(mainReason, settled);
      return settled;
    };
    let savedReason: SavedRunReason | undefined;
    const launchUnmarked: PipelineControlLaunch = async (...args) => {
      const settled = await launch(...args);
      if (stored === null)
        void countUnreadControl(route, executionsDir, executionId, settled);
      else if (savedReason) countSavedRunControl(savedReason, settled);
      return settled;
    };
    const runMarkedHere: PipelineControlLaunch = async (
      dispatched,
      signal,
      secrets,
    ) => {
      await (
        await import('./daemon-pipeline-launch-catalog')
      ).unsettleDaemonLaunch(executionsDir, executionId);
      return launchInMain(dispatched, signal, secrets);
    };
    const takeOver: PipelineControlLaunch = async (
      dispatched,
      signal,
      secrets,
    ) => {
      const settled = await runMarkedHere(dispatched, signal, secrets);
      await route.forgetDaemonRun(executionsDir, executionId);
      await (
        await import('./daemon-pipeline-launch-catalog')
      ).recordDaemonLaunchCatalog(executionsDir, executionId, undefined);
      return settled;
    };
    const startsHere =
      control.operation !== 'worker.pipeline.matrixVariant.cancel';
    const executesRun = (): boolean =>
      !rerun && getActiveExecutionHandle(executionId) !== undefined;
    const continuesOwnRun = startsHere && !marked && executesRun();
    if (
      !marked &&
      startsHere &&
      !continuesOwnRun &&
      !(stored && isStaleResume(control, stored))
    )
      await route.holdDaemonForAppRun();
    let grant: ExecutionSecretGrantHandle | undefined;
    if (
      control.operation === 'worker.pipeline.execution.resume' ||
      control.operation === 'worker.pipeline.execution.retry' ||
      control.operation === 'worker.pipeline.matrixJob.retry'
    ) {
      if (!marked)
        await route.drainDaemonCommitHooksBeforeTakeover(
          executionId,
          executionsDir,
        );
      if (secretBindings.length) control.params.secrets = [...secretBindings];
      grant = getDesktopExecutionSecrets().stage(
        { operation: control.operation, key: requestId },
        secretBindings,
      );
    } else if (secretBindings.length)
      throw new Error('This control takes no secrets.');
    const runHere = admitted(async (dispatched, signal, secrets) => {
      if (continuesOwnRun && !executesRun())
        await route.holdDaemonForAppRun(signal);
      return launchUnmarked(dispatched, signal, secrets);
    });
    const leaveToApp: PipelineControlLaunch = async (
      dispatched,
      signal,
      secrets,
    ) => {
      if (!rerun)
        await route.drainDaemonCommitHooksBeforeTakeover(
          executionId,
          executionsDir,
        );
      releaseControl();
      return runHere(dispatched, signal, secrets);
    };
    const handOver: PipelineControlLaunch = async (
      dispatched,
      signal,
      secrets,
    ) => {
      const settled = await handOverSavedRun({
        control: dispatched,
        signal,
        secretEnv: secrets.env,
        brings,
        route,
        runtime: executionRuntime,
        onLeft: (reason) => {
          savedReason = reason;
        },
      });
      if (settled) {
        countSavedRunControl('served', settled);
        return settled;
      }
      if (signal.aborted) throw canopyCancelledError();
      return leaveToApp(dispatched, signal, secrets);
    };
    const kept: PipelineControlLaunch = (dispatched, signal, secrets) => {
      if (stored) savedReason = 'live';
      return runHere(dispatched, signal, secrets);
    };
    const routed: PipelineControlLaunch =
      marked && stored
        ? async (dispatched, signal, secrets) => {
            if (isStaleResume(dispatched, stored))
              return { outcome: 'stale_noop', state: stored };
            let resumeAfterCancel = false;
            let strictRefused = false;
            let appReason: DaemonControlAppReason = 'unexplained';
            const onApp = (reason: DaemonControlAppReason): void => {
              appReason = reason;
            };
            const leftReason = (): DaemonControlAppReason =>
              mark?.damaged ? 'damaged_mark' : appReason;
            const gated = await withDaemonControlStartGates(
              dispatched,
              stored,
              async () => {
                const authorization = await authorizeDaemonPipelineControl(
                  dispatched,
                  stored,
                  brings.cwd,
                );
                if (
                  dispatched.operation !==
                  'worker.pipeline.matrixVariant.cancel'
                )
                  await assertNotHeld();
                const secretEnv =
                  dispatched.operation ===
                  'worker.pipeline.matrixVariant.cancel'
                    ? await redeemVariantCancelSecrets(
                        dispatched,
                        stored,
                        signal,
                      )
                    : secrets.env;
                const located = await resolveReplayLocation(
                  stored,
                  executionRuntime,
                ).catch(() => stored);
                const { env, claudeWorkerStrictMcp } = await (
                  await import('./pipeline-resume-service')
                ).currentPipelineControlEnv(located, brings);
                const strict = await import('./daemon-pipeline-worker-control');
                const launchedStrictMcp = await (
                  await import('./daemon-pipeline-launch-catalog')
                ).readDaemonLaunchStrictMcp(executionsDir, executionId);
                const continuesChild =
                  isChild && !retriesChild && !daemonOnly && !mark?.damaged;
                const source =
                  isFailedOnlyRetry(dispatched) && !retriesChild
                    ? await strict.daemonFailedRetrySource(stored)
                    : stored;
                const mode =
                  mark === null ||
                  daemonOnly ||
                  (continuesChild && ownMark === null)
                    ? null
                    : strict.daemonStrictControlMode(
                        mark,
                        claudeWorkerStrictMcp !== launchedStrictMcp,
                      );
                const relaunch =
                  async (): Promise<DaemonPipelineLaunch | null> =>
                    (
                      await import('./daemon-pipeline-relaunch')
                    ).buildDaemonPipelineRelaunch(source, {
                      runtime: executionRuntime,
                      env,
                      repoPath: brings.repoPath,
                      inputs: brings.inputs,
                      claudeWorkerStrictMcp,
                      ranInDaemon: !isChild && launchedStrictMcp !== null,
                      signal,
                      authorization,
                    });
                let app = false;
                let launch: DaemonPipelineLaunch | undefined;
                if (continuesChild) {
                  onApp('child_run');
                  launch = (await relaunch()) ?? undefined;
                }
                if (continuesChild && (launch || ownMark === null))
                  app = !launch;
                else if (mark !== null && !daemonOnly) {
                  strictRefused = true;
                  const check = {
                    mark,
                    failedOnlyRetry: isFailedOnlyRetry(dispatched),
                    replayAt: brings,
                    claudeWorkerStrictMcp,
                    onApp,
                  };
                  const checked =
                    mode === null
                      ? await strict.daemonChildWorkflowsTarget(
                          source,
                          executionRuntime,
                          check,
                        )
                      : await strict.daemonWorkerControlTarget(
                          source,
                          executionRuntime,
                          { mode, ...check },
                        );
                  const target =
                    mode === null && checked === 'daemon'
                      ? await strict.daemonAppTurnsTarget(
                          source,
                          executionRuntime,
                          check,
                        )
                      : checked;
                  if (target === 'relaunch')
                    launch =
                      (await relaunch().catch((error: unknown) => {
                        if (
                          signal.aborted ||
                          mark.damaged ||
                          !(mark.modelSteps || mark.commitHooks)
                        )
                          throw error;
                        return null;
                      })) ?? undefined;
                  app = target !== 'daemon' && !launch;
                  strictRefused = false;
                }
                if (
                  !app &&
                  !launch &&
                  !admitsDaemonCommitPreference(source.pipeline_snapshot, env, {
                    runtimeModels: mark?.runtimeModels === true,
                    modelProviders: mark?.modelProviders === true,
                    appTurns: mark?.appTurns,
                  })
                ) {
                  onApp('commit_preference');
                  const rebuilt = await relaunch().catch(() => null);
                  const needsAppTurnsMissingAtStart =
                    rebuilt?.appTurns !== undefined;
                  if (rebuilt && !needsAppTurnsMissingAtStart) launch = rebuilt;
                  app = !launch;
                }
                return {
                  secretEnv,
                  env,
                  app,
                  ...(launch && { launch }),
                  ...(!daemonOnly && {
                    relaunch:
                      dispatched.operation ===
                      'worker.pipeline.matrixVariant.cancel'
                        ? (): Promise<DaemonPipelineLaunch | null> =>
                            relaunch().catch(() => null)
                        : relaunch,
                  }),
                };
              },
              (gatedPrepared) => {
                let prepared = gatedPrepared;
                if (prepared?.app && !daemonOnly) {
                  if (
                    dispatched.operation !==
                    'worker.pipeline.matrixVariant.cancel'
                  ) {
                    mainReason = leftReason();
                    return Promise.resolve(null);
                  }
                  resumeAfterCancel = true;
                }
                if (
                  prepared &&
                  !resumeAfterCancel &&
                  isWorkflowRunHeldNow(heldRunId, heldRunInitiator)
                ) {
                  if (
                    dispatched.operation !==
                    'worker.pipeline.matrixVariant.cancel'
                  )
                    throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
                  prepared = null;
                }
                if (prepared?.launch && !resumeAfterCancel)
                  mainReason = leftReason();
                return route.controlPipelineInDaemon(
                  dispatched,
                  prepared && !resumeAfterCancel
                    ? daemonCarryOf(prepared, brings, executionId)
                    : { secretEnv: {}, holdPaused: true },
                  executionsDir,
                  () => {
                    if (!isWorkflowRunHeldNow(heldRunId, heldRunInitiator))
                      return 'send';
                    if (
                      dispatched.operation !==
                      'worker.pipeline.matrixVariant.cancel'
                    )
                      throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
                    return 'holdPaused';
                  },
                );
              },
            );
            const settled = gated.settled;
            if (settled) countWorkflowControl('served', settled);
            if (gated.refusal && (settled || strictRefused))
              throw gated.refusal;
            if (
              resumeAfterCancel &&
              settled?.outcome === 'updated' &&
              settled.state.status === 'paused'
            )
              return { ...settled, resumeAfterCancel: true };
            if (settled) return settled;
            if (retriesChild && !rerun)
              throw new Error('Only root executions can be retried');
            if (daemonOnly && !rerun && startsHere)
              throw new Error(DAEMON_NO_APP_RUN_LOST_MESSAGE);
            if (startsHere) await route.holdDaemonForAppRun(signal);
            if (rerun)
              return admitted(launchInMain)(dispatched, signal, secrets);
            await route.drainDaemonCommitHooksBeforeTakeover(
              executionId,
              executionsDir,
            );
            if (dispatched.operation === 'worker.pipeline.matrixVariant.cancel')
              return admitted(runMarkedHere)(dispatched, signal, secrets);
            return admitted(takeOver)(dispatched, signal, secrets);
          }
        : handsOver
          ? handOver
          : kept;
    const staged = stagePipelineControl(requestId, routed);
    let result: Awaited<
      ReturnType<
        ReturnType<typeof getDesktopCanopyRuntime>['pipelineRuns']['control']
      >
    >;
    let capture: ReturnType<typeof staged.take>;
    try {
      result = await getDesktopCanopyRuntime().pipelineRuns.control({
        control,
        origin:
          typeof origin === 'object'
            ? origin
            : origin === 'automation'
              ? { kind: 'automation', sourceId: executionId }
              : { kind: 'client', sourceId: LOCAL_PRINCIPAL },
        owner: pipelineExecutionOwnerOf(stored?.execution_context),
      });
    } finally {
      capture = staged.take();
      grant?.revoke();
    }
    if (result.status === 'completed') {
      if (capture.settlement) return capture.settlement;
      const state = await readStoredPipelineExecution(
        result.execution.executionId,
      );
      if (state) return { outcome: result.outcome, state };
    }
    if (capture.error instanceof Error) throw capture.error;
    if (
      result.status !== 'completed' &&
      result.error &&
      pipelineSandboxErrorCodeFromWorker(result.error.code)
    )
      throw new CanopyOperationError(result.error);
    throw new Error(
      result.status === 'completed'
        ? 'The workflow run could not be changed.'
        : (result.error?.message ?? 'The workflow run could not be changed.'),
    );
  } finally {
    releaseControl();
  }
}

function isRunByThisApp(state: ExecutionState): boolean {
  return (
    hasActiveExecution(state.id) ||
    ((state.status === 'pending' || state.status === 'running') &&
      state.owner_pid === process.pid)
  );
}

interface PreparedHandover {
  readonly launch: DaemonPipelineLaunch;
  readonly secretEnv: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, string>>;
}

async function handOverSavedRun(request: {
  readonly control: PipelineControlRequest;
  readonly signal: AbortSignal;
  readonly secretEnv: Readonly<Record<string, string>>;
  readonly brings: PipelineControlBrings;
  readonly route: PipelineDaemonRouteGateway;
  readonly runtime: ExecutionRuntime;
  readonly onLeft: (reason: SavedRunReason) => void;
}): Promise<PipelineControlSettlement | null> {
  const { control, signal, brings, route, runtime, onLeft } = request;
  const { executionsDir } = runtime;
  const leave = (
    reason:
      | SavedRunKeptReason
      | 'commit_preference'
      | 'latched'
      | 'live'
      | 'state_unreadable'
      | 'cancel_only',
  ): null => {
    onLeft(reason);
    return null;
  };
  const read = await loadExecutionClaim(
    control.params.executionId,
    executionsDir,
  ).catch(() => null);
  if (!read) return leave('state_unreadable');
  const { state, claim } = read;
  const variantCancel =
    control.operation === 'worker.pipeline.matrixVariant.cancel';
  if (isRunByThisApp(state)) return leave('live');
  if (isStaleResume(control, state)) return null;
  if (variantCancel && !(await variantCancelResumes(control, state)))
    return leave('cancel_only');
  if (!route.selectDaemonPipelineControl()) return leave('latched');
  const { buildSavedRunLaunch, savedRunKeptInApp } =
    await import('./daemon-pipeline-relaunch');
  const reason =
    state.parent_execution_id !== undefined &&
    control.operation === 'worker.pipeline.execution.retry'
      ? 'child_run'
      : savedRunKeptInApp(state, isFailedOnlyRetry(control));
  if (reason) return leave(reason);
  const { settled } = await withDaemonControlStartGates(
    control,
    state,
    async (): Promise<PreparedHandover | null> => {
      const authorization = await authorizeDaemonPipelineControl(
        control,
        state,
        brings.cwd,
      );
      if (!variantCancel)
        await assertWorkflowRunNotHeldByRollback(
          state.pipeline_id,
          state.initiator,
        );
      const located = await resolveReplayLocation(state, runtime).catch(
        () => state,
      );
      const { env, claudeWorkerStrictMcp } = await (
        await import('./pipeline-resume-service')
      ).currentPipelineControlEnv(located, brings);
      const built = await buildSavedRunLaunch(state, {
        runtime,
        env,
        repoPath: brings.repoPath,
        inputs: brings.inputs,
        claudeWorkerStrictMcp,
        signal,
        authorization,
      });
      if (!built.ok) return leave(built.reason);
      if (
        !admitsDaemonCommitPreference(state.pipeline_snapshot, env, {
          runtimeModels:
            built.launch.pipelineLaunch.runtimeModels !== undefined,
          modelProviders:
            built.launch.pipelineLaunch.modelProviders !== undefined,
          appTurns: built.launch.appTurns,
        })
      )
        return leave('commit_preference');
      return {
        launch: built.launch,
        env,
        secretEnv: variantCancel
          ? await redeemVariantCancelSecrets(control, state, signal)
          : request.secretEnv,
      };
    },
    (prepared) => {
      const isHeld = (): boolean =>
        isWorkflowRunHeldNow(state.pipeline_id, state.initiator);
      if (!prepared) return Promise.resolve(null);
      if (variantCancel && isHeld()) {
        onLeft('held');
        return Promise.resolve(null);
      }
      return route.controlPipelineInDaemon(
        control,
        {
          ...daemonCarryOf(prepared, brings, control.params.executionId),
          claimRevision: claim,
          onLeftToApp: onLeft,
        },
        executionsDir,
        () => {
          if (isHeld()) throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
          return 'send';
        },
      );
    },
  );
  return settled;
}

export function remoteControlBrings(request: {
  readonly portalCommandId?: string;
  readonly onEvent?: ExecutionOptions['onEvent'];
  readonly onStepOutput?: ExecutionOptions['onStepOutput'];
}): PipelineControlBrings {
  const { portalCommandId, onEvent, onStepOutput } = request;
  return {
    ...(portalCommandId && { remoteCommand: true as const }),
    ...((onEvent || onStepOutput) && {
      observers: {
        ...(onEvent && { onEvent }),
        ...(onStepOutput && { onStepOutput }),
      },
    }),
  };
}

function daemonCarryOf(
  prepared: Pick<
    DaemonPipelineControlCarry,
    'secretEnv' | 'env' | 'launch' | 'relaunch'
  >,
  brings: PipelineControlBrings,
  executionId: string,
): DaemonPipelineControlCarry {
  const { env: _env, keepsStarter, ...rest } = brings;
  void _env;
  const { secretEnv, env, launch, relaunch } = prepared;
  return {
    ...rest,
    ...(keepsStarter && {
      keepsStarter: {
        onUnproven: async (): Promise<void> => {
          const { getAutomationsService } =
            await import('../automations/service');
          getAutomationsService().noteUnprovenResume(executionId);
        },
      },
    }),
    secretEnv,
    env,
    ...(launch && { launch }),
    ...(relaunch && { relaunch }),
  };
}

const SPLIT_LOCKED_CONTROL: Record<
  PipelineControlRequest['operation'],
  string
> = {
  'worker.pipeline.execution.resume': 'resuming a workflow execution',
  'worker.pipeline.execution.retry': 'retrying a workflow execution',
  'worker.pipeline.matrixJob.retry': 'retrying a workflow matrix job',
  'worker.pipeline.matrixVariant.cancel': 'resuming a workflow execution',
};

async function withDaemonControlStartGates<T, P>(
  control: PipelineControlRequest,
  stored: ExecutionState,
  prepare: () => Promise<P>,
  send: (prepared: P | null) => Promise<T>,
): Promise<{ readonly settled: T; readonly refusal?: Error }> {
  const variantCancel =
    control.operation === 'worker.pipeline.matrixVariant.cancel';
  if (variantCancel && !(await variantCancelResumes(control, stored)))
    return { settled: await send(null) };
  let sent = false;
  const sendOnce = (prepared: P): Promise<T> => {
    sent = true;
    return send(prepared);
  };
  let admission: { release(): void } | undefined;
  let releaseSplitStarts: (() => void) | undefined;
  try {
    const prepared = await prepare();
    admission = getResourceMonitorService().reservePipelineExecutionStart(
      (control.operation === 'worker.pipeline.execution.retry'
        ? control.params.newExecutionId
        : undefined) ?? control.params.executionId,
    );
    const { project_id: projectId, worktree_id: worktreeId } = stored;
    if ((stored.scope ?? 'worktree') === 'worktree' && projectId && worktreeId)
      releaseSplitStarts = holdSplitStartsForWorkflowControl(
        projectId,
        worktreeId,
        control.operation === 'worker.pipeline.execution.retry' &&
          control.params.newExecutionId !== undefined
          ? 'starting over a workflow execution'
          : SPLIT_LOCKED_CONTROL[control.operation],
      );
    const settled =
      projectId && worktreeId
        ? await (
            await import('../lib/workspace-target-exclusion')
          ).withWorkspaceTargetRuntimeStartReservation(
            projectId,
            worktreeId,
            () => sendOnce(prepared),
          )
        : await sendOnce(prepared);
    return { settled };
  } catch (error) {
    if (!variantCancel || sent) throw error;
    return {
      settled: await send(null),
      refusal: error instanceof Error ? error : new Error(String(error)),
    };
  } finally {
    releaseSplitStarts?.();
    if (admission) {
      admission.release();
      notifyExecutionSlotFreed();
    }
  }
}

function isStaleResume(
  control: PipelineControlRequest,
  stored: ExecutionState,
): boolean {
  if (
    control.operation !== 'worker.pipeline.execution.resume' ||
    !control.params.allowStaleNoop
  )
    return false;
  if (
    stored.status === 'success' ||
    stored.status === 'failure' ||
    stored.status === 'cancelled'
  )
    return true;
  const reasonIds = control.params.statusReasonIds;
  if (!reasonIds?.length) return false;
  const active = new Set(stored.status_reasons.map((reason) => reason.id));
  if (stored.shutdown_checkpoint) active.add(stored.shutdown_checkpoint.id);
  return !reasonIds.some((id) => active.has(id));
}

async function variantCancelResumes(
  control: Extract<
    PipelineControlRequest,
    { operation: 'worker.pipeline.matrixVariant.cancel' }
  >,
  stored: ExecutionState,
): Promise<boolean> {
  const { prepareMatrixVariantCancellation } =
    await import('@canopy/execution-engine/node/pipelines/executor');
  try {
    return (
      prepareMatrixVariantCancellation(structuredClone(stored), {
        executionId: control.params.executionId,
        jobId: control.params.jobId,
        variantJobId: control.params.variantJobId,
      }).status === 'pending'
    );
  } catch {
    return false;
  }
}

function isFailedOnlyRetry(control: PipelineControlRequest): boolean {
  return (
    control.operation === 'worker.pipeline.execution.retry' &&
    control.params.mode === 'failed_only'
  );
}

const controlling = new Set<string>();
const CONTROL_UNDER_WAY = 'Another control of this workflow run is under way.';

async function authorizeDaemonPipelineControl(
  control: PipelineControlRequest,
  state: ExecutionState,
  cwd?: string,
): ReturnType<typeof authorizePipelineReplay> {
  if (
    (state.scope ?? 'worktree') === 'worktree' &&
    state.project_id &&
    state.worktree_id
  ) {
    assertNotSplitLocked(
      state.project_id,
      state.worktree_id,
      SPLIT_LOCKED_CONTROL[control.operation],
    );
  }
  await guardStoredBotPath(state.cwd);
  if (cwd !== undefined) await guardStoredBotPath(cwd);
  return authorizePipelineReplay(state);
}

async function redeemVariantCancelSecrets(
  control: PipelineControlRequest,
  state: ExecutionState,
  signal: AbortSignal,
): Promise<Readonly<Record<string, string>>> {
  const bindings = await buildPipelineSecretBindings({
    workspaceId: state.project_id,
  });
  if (!bindings.length) return {};
  const audience: ExecutionSecretAudience = {
    operation: 'worker.pipeline.execution.resume',
    key: `${control.params.requestId}:variant-cancel`,
  };
  const secrets = getDesktopExecutionSecrets();
  const grant = secrets.stage(audience, bindings);
  try {
    return (await secrets.redeem({ audience, bindings }, signal)).env;
  } finally {
    grant.revoke();
  }
}

export async function sweepOrphanedPipelinesThroughLocalWorker(
  executionIds: readonly string[],
): Promise<number> {
  let failures = 0;
  for (
    let start = 0;
    start < executionIds.length;
    start += WORKER_PIPELINE_SWEEP_MAX
  ) {
    const result = await getDesktopCanopyRuntime().pipelineRuns.sweep(
      executionIds.slice(start, start + WORKER_PIPELINE_SWEEP_MAX),
      randomUUID(),
    );
    if (result.status !== 'completed')
      throw new Error(
        result.error?.message ??
          'Interrupted workflow runs could not be recovered.',
      );
    failures += result.result.failureCount;
  }
  return failures;
}

export async function checkpointPipelinesThroughLocalWorker(): Promise<void> {
  const requestId = randomUUID();
  let result: Awaited<
    ReturnType<
      ReturnType<typeof getDesktopCanopyRuntime>['pipelineRuns']['checkpoint']
    >
  >;
  try {
    result = await getDesktopCanopyRuntime().pipelineRuns.checkpoint(requestId);
  } catch (error) {
    takePipelineRecoveryCapture(requestId);
    throw error;
  }
  const capture = takePipelineRecoveryCapture(requestId);
  if (result.status === 'completed') return;
  if (capture.error instanceof Error) throw capture.error;
  throw new Error(
    result.error?.message ?? 'Some workflow runs could not be paused.',
  );
}
