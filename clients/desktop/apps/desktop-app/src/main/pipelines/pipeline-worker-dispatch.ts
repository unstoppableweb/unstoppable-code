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
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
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
  claimRemoteControlPipelineStart,
  resolvePipelineDaemonRoute,
} from './daemon-pipeline-route-context';
import {
  DAEMON_PIPELINE_CONTROL_REFUSED_MESSAGE,
  getDaemonPipelineExecutionHandle,
} from './daemon-pipeline-execution';
import { randomUUID } from 'node:crypto';
import { admitsDaemonCommitPreference } from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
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
import type { DaemonWorkerControlReplayAt } from './daemon-pipeline-worker-control';
import type {
  ExecutionHandle,
  ExecutionOptions,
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
  definitionSourceOf,
  stagePipelineLaunch,
  pipelineCancelMark,
  readPipelineCancelCapture,
  readStoredPipelineExecution,
  stagePipelineControl,
  takePipelineRecoveryCapture,
  type PipelineControlLaunch,
  type PipelineControlSettlement,
} from './pipeline-worker-host';

/*
 * The start and cancel chokepoints of every desktop caller reach the local
 * pipeline worker here (CAN-4140): core records the run, then dispatches
 * `worker.pipeline.execution.start` or `.cancel` through the local worker.
 * Legacy callers keep their results: the live handle, the full cancelled
 * state and the executor's own error come back from the in-process host.
 */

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

/**
 * The daemon's page where it holds the operation ledger (CAN-9238), else the
 * in-process list.
 */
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

/**
 * An execution's initiated-work runs, newest first, read through
 * `core.operation.list`: the transient-retry re-arm continues the attempt
 * count its latest retry recorded (CAN-4175).
 */
export async function listPipelineExecutionInitiatedRuns(
  executionId: string,
): Promise<OperationRecord[]> {
  return listOperations({
    scope: { executionId },
    kinds: [CORE_INITIATED_WORK_RUN_KIND],
    pageSize: 50,
  });
}

/**
 * An execution's resume and recovery controls, read through
 * `core.operation.list`: the transient-retry re-arm checks whether an
 * interrupted retry's resume began (CAN-4175).
 */
export async function listPipelineExecutionControls(
  executionId: string,
): Promise<OperationRecord[]> {
  return listOperations({
    scope: { executionId },
    kinds: [CORE_PIPELINE_CONTROL_KIND],
    pageSize: 50,
  });
}

/**
 * Every handle that runs an execution, a start's or a resume's, carries its
 * event subscribers and its core run record.
 */
export function followExecutionHandle(handle: ExecutionHandle): void {
  attachPipelineHandle(handle);
  peekDesktopCanopyRuntime()?.pipelineRuns.reattach(handle.id);
}

/**
 * Start a run core has admitted and authorized: `options.executionId` and
 * its resolved owner (`executionContext`) are required. Resolves with the
 * executor's live handle.
 */
export async function startPipelineThroughLocalWorker(
  pipeline: Pipeline,
  options: ExecutionOptions & {
    executionId: string;
    executionContext: string;
    secretBindings: readonly ExecutionSecretBinding[];
  },
): Promise<ExecutionHandle> {
  const { executionId, executionContext, secretBindings } = options;
  // CAN-9910 P1: every local start goes to the daemon. A Remote Control one
  // (the bridge's `pipelines:execute`, Portal) stays in process (CAN-8398),
  // and a latched daemon refuses the start before anything is staged.
  const gateway = await resolvePipelineDaemonRoute();
  const remoteControl =
    claimRemoteControlPipelineStart() ||
    options.initiationSource === 'portal' ||
    options.portalCommandId !== undefined;
  const route = gateway.selectDaemonPipeline({ remoteControl })
    ? gateway
    : null;
  const built = route
    ? await route.buildDaemonPipelineLaunch(pipeline, options)
    : null;
  if (route && built && !built.ok)
    route.noteDaemonPipelineIneligible(built.reason);
  // The failed-rollback records are read before admission checks them.
  await whenRollbackDisabledLoaded();
  assertScheduleLaunchAllowed(
    options.initiator,
    options.pipelinePreferenceLocator?.type === 'file'
      ? undefined
      : options.pipelineId,
  );
  // Admission may refuse a launch. Do not leave an unredeemed grant behind.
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
        workspaceId: options.projectId ?? null,
        worktreeId: options.worktreeId ?? null,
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

/**
 * Cancel an execution through core and the local worker, resolving with the
 * full cancelled state; the executor's own error is rethrown as it was.
 */
export async function cancelPipelineThroughLocalWorker(
  executionId: string,
): Promise<ExecutionState> {
  let result: Awaited<
    ReturnType<
      ReturnType<typeof getDesktopCanopyRuntime>['pipelineRuns']['cancel']
    >
  >;
  const mark = pipelineCancelMark(executionId);
  try {
    result = await getDesktopCanopyRuntime().pipelineRuns.cancel(
      executionId,
      LOCAL_PRINCIPAL,
    );
  } catch (error) {
    const failed = readPipelineCancelCapture(executionId, mark);
    throw failed.error instanceof Error ? failed.error : error;
  }
  // A completed cancel's state is the latest one, even when this call joined
  // a cancel that settled before its mark; only a failure must be this one's.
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

/**
 * Archive teardown's cancel through core's run records: stop the
 * execution's live processes within the worker's bounded wait. Rejects when
 * the run is still stopping; its cancel request and running state stay for
 * a later retry.
 */
export async function drainPipelineThroughLocalWorker(
  executionId: string,
): Promise<void> {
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

/**
 * Run a recovery control (CAN-4141) through core and the local worker: core
 * records it under the execution's run, or a run of its own, then dispatches
 * it keyed by `requestId`. `launch` is the entry point's host side, which
 * acts on the dispatched command. Legacy callers keep their results: the
 * full state comes back, and the entry point's own error is rethrown.
 */
export async function controlPipelineThroughLocalWorker(
  control: PipelineControlRequest,
  launch: PipelineControlLaunch,
  origin: 'client' | 'automation' | OperationOrigin,
  secretBindings: readonly ExecutionSecretBinding[],
  /**
   * The control stays in the app even for a run the daemon has (CAN-9910
   * S3): a Remote Control command, whose receipt and event forwarding only
   * the app's executor keeps, or a rerun, which starts a run of its own.
   */
  appOnly = false,
  /** A Resume's own folder, where the app's replay resolves its actions. */
  replayAt: DaemonWorkerControlReplayAt = {},
): Promise<PipelineControlSettlement> {
  const { executionId, requestId } = control.params;
  // One control at a time (CAN-9910 S3), taken before anything is read: an
  // overlapping control of a run the daemon has would swap or release the
  // bindings of the run the first one resumed, or take it over meanwhile.
  // A run the daemon never had is released again once that is known.
  if (controlling.has(executionId)) throw new Error(CONTROL_UNDER_WAY);
  controlling.add(executionId);
  let held = true;
  try {
    // A run the daemon executes takes no recovery control until it settles
    // (D10): neither the run it follows nor one the stored state shows another
    // live process (the daemon's host, after an app restart) still executing.
    // Checked under the lock, so a control that just resumed it is seen.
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
    // A run this app sent to the daemon is controlled there, from its durable
    // mark, so no second writer in this app takes it (CAN-9910 S3).
    const mark =
      stored === null
        ? null
        : await route.readDaemonRunMark(executionsDir, executionId);
    const marked = mark !== null;
    if (!marked) {
      controlling.delete(executionId);
      held = false;
    }
    // A run the daemon has is never taken over because the daemon is latched
    // (CAN-9910 P1): the control is refused and nothing runs in the app.
    if (marked && !appOnly && !route.selectDaemonPipelineControl())
      throw route.daemonPipelineUnavailable('latched');
    const inDaemon = marked && !appOnly;
    // A start over is a run of its own: its source is never taken over.
    const rerun =
      control.operation === 'worker.pipeline.execution.retry' &&
      control.params.newExecutionId !== undefined;
    // CAN-9910: a resume, retry or start over starts work of the saved run's
    // workflow, so a rollback hold refuses it as it refuses a launch. A
    // variant cancel is never refused: it records the cancel and leaves the
    // run paused when its resume is held.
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
    // A marked run the app takes over is the app's once its own control went
    // through: its mark goes then, so no later control sends it back, and a
    // refused control leaves it. A rerun leaves its source alone.
    const takeOver: PipelineControlLaunch = async (
      dispatched,
      signal,
      secrets,
    ) => {
      const settled = await launch(dispatched, signal, secrets);
      await route.forgetDaemonRun(executionsDir, executionId);
      return settled;
    };
    // A control that stays in the app (appOnly) of a strictly checked run
    // is checked as the daemon route checks it before the app takes the run
    // over: anything the walk can't settle refuses, mark kept (CAN-9909).
    const checkedTakeOver: PipelineControlLaunch = async (
      dispatched,
      signal,
      secrets,
    ) => {
      const strict = await import('./daemon-pipeline-worker-control');
      const mode =
        mark === null ? null : await strict.daemonStrictControlMode(mark);
      if (mode !== null && mark !== null && stored !== null)
        await strict.daemonWorkerControlTarget(stored, executionRuntime, {
          mode,
          mark,
          replayAt,
          appRuns: true,
          failedOnlyRetry: isFailedOnlyRetry(dispatched),
        });
      return takeOver(dispatched, signal, secrets);
    };
    let grant: ExecutionSecretGrantHandle | undefined;
    if (
      control.operation === 'worker.pipeline.execution.resume' ||
      control.operation === 'worker.pipeline.execution.retry' ||
      control.operation === 'worker.pipeline.matrixJob.retry'
    ) {
      // The app takes the run over: its own post-process runs the commit hooks
      // from here, so first claim what the daemon left unclaimed (CAN-6012 D3).
      // A run the daemon keeps keeps its hooks with its follower.
      if (!inDaemon)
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
    const routed: PipelineControlLaunch =
      inDaemon && stored
        ? async (dispatched, signal, secrets) => {
            // An obsolete usage-limit Resume starts nothing: answered from
            // the stored run before any gate, as the app's own Resume is.
            if (isStaleResume(dispatched, stored))
              return { outcome: 'stale_noop', state: stored };
            let resumeAfterCancel = false;
            // Set while the worker check runs: a refusal it raised stands
            // even when the daemon no longer holds the run, so nothing takes
            // it over here and its mark stays.
            let strictRefused = false;
            const gated = await withDaemonControlStartGates(
              dispatched,
              stored,
              // The same checks the app's own control applies (CAN-9910 S3),
              // and the secrets and environment the run goes on with. A
              // variant cancel needs them only for the resume it may start.
              async () => {
                await authorizeDaemonPipelineControl(dispatched, stored);
                // A variant cancel is never refused here: a hold leaves it
                // recording the cancel, paused, below.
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
                const { env, claudeWorkerStrictMcp } = await (
                  await import('./pipeline-resume-service')
                ).currentPipelineControlEnv(stored);
                // CAN-9909: a run the daemon took as a plain worker, or with
                // only the app's desktop host, goes on there only while the
                // real classifier still admits its stored definition; a model
                // step goes on in the app, and anything it can't settle
                // refuses here, mark kept.
                const strict = await import('./daemon-pipeline-worker-control');
                const mode =
                  mark === null
                    ? null
                    : await strict.daemonStrictControlMode(
                        mark,
                        claudeWorkerStrictMcp,
                      );
                let app = false;
                if (mode !== null && mark !== null) {
                  strictRefused = true;
                  app =
                    (await strict.daemonWorkerControlTarget(
                      stored,
                      executionRuntime,
                      {
                        mode,
                        mark,
                        failedOnlyRetry: isFailedOnlyRetry(dispatched),
                      },
                    )) === 'app';
                  strictRefused = false;
                }
                return { secretEnv, env, app };
              },
              // A held control (null) starts nothing, so it brings no
              // secrets and no environment for a run to go on with.
              (gatedPrepared) => {
                let prepared = gatedPrepared;
                // Only the continuation needs the app's commit helper, or
                // the app's executor for a worker run's model step. The
                // live host still owns the paused variant, so let it record
                // the cancel before the app takes over through Resume.
                if (
                  prepared &&
                  (prepared.app ||
                    !admitsDaemonCommitPreference(
                      stored.pipeline_snapshot,
                      prepared.env,
                    ))
                ) {
                  if (
                    dispatched.operation !==
                    'worker.pipeline.matrixVariant.cancel'
                  )
                    return Promise.resolve(null);
                  resumeAfterCancel = true;
                }
                // A hold taken while the gates prepared: a start is refused,
                // a variant cancel only records the cancel.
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
                return route.controlPipelineInDaemon(
                  dispatched,
                  prepared && !resumeAfterCancel
                    ? prepared
                    : { secretEnv: {}, holdPaused: true },
                  executionsDir,
                  // CAN-9910: rechecked right before each send, the resend
                  // after a reconnect too.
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
            // A variant cancel the app admitted no resume for is recorded and
            // leaves the run paused; the refusal says why it did not go on,
            // as the app's own cancel says it.
            if (gated.refusal && (settled || strictRefused))
              throw gated.refusal;
            if (
              resumeAfterCancel &&
              settled?.outcome === 'updated' &&
              settled.state.status === 'paused'
            )
              return { ...settled, resumeAfterCancel: true };
            if (settled) return settled;
            // Either the refreshed model needs the app or the daemon no
            // longer holds the run. A start over then starts in the app, as
            // a start the daemon can't run does; anything else is taken over.
            if (rerun) return admitted(launch)(dispatched, signal, secrets);
            await route.drainDaemonCommitHooksBeforeTakeover(
              executionId,
              executionsDir,
            );
            // A variant cancel only records the cancellation here, whether
            // the check passed, never ran, or a gate stopped its resume: it
            // never takes the run over, so the mark stays. The Resume after
            // it is a control of its own, checked again, and the mark goes
            // only when that Resume goes on in the app (CAN-9909).
            if (dispatched.operation === 'worker.pipeline.matrixVariant.cancel')
              return admitted(launch)(dispatched, signal, secrets);
            return admitted(takeOver)(dispatched, signal, secrets);
          }
        : // Here too a variant cancel never drops the mark (CAN-9909).
          marked &&
            !rerun &&
            control.operation !== 'worker.pipeline.matrixVariant.cancel'
          ? admitted(checkedTakeOver)
          : admitted(launch);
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
      // Core answered from its record of an earlier dispatch of this key.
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
    if (held) controlling.delete(executionId);
  }
}

/** The split-lock refusal's label for each control, as the app's own paths word it. */
const SPLIT_LOCKED_CONTROL: Record<
  PipelineControlRequest['operation'],
  string
> = {
  'worker.pipeline.execution.resume': 'resuming a workflow execution',
  'worker.pipeline.execution.retry': 'retrying a workflow execution',
  'worker.pipeline.matrixJob.retry': 'retrying a workflow matrix job',
  'worker.pipeline.matrixVariant.cancel': 'resuming a workflow execution',
};

/**
 * The gates an app start takes, applied to a daemon control that starts
 * work (CAN-9910 S3): the app's own checks and the run's secrets
 * (`prepare`), pipeline execution admission, so the configured concurrency
 * and memory limits hold, and the worktree's start reservation, so archive
 * and Auto Delete see the pending start. Admission and the reservation are
 * held until the daemon answered and the run's follower is in. Resume and
 * both retries start work and are refused when a gate refuses. A variant
 * cancel is never refused itself, as the app's own cancel records the
 * cancel before its Resume is checked: it passes the gates only when it
 * would leave the run ready to go on, and otherwise, or when a gate refuses,
 * it goes with no secrets and `holdPaused`, so the daemon records the
 * cancel and leaves the run paused. `refusal` is then the gate's answer.
 */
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
    // Everything the run goes on with is prepared before the send, so a
    // preparation failure leaves nothing sent and a variant cancel is
    // still recorded, held.
    const prepared = await prepare();
    admission = getResourceMonitorService().reservePipelineExecutionStart();
    const { project_id: projectId, worktree_id: worktreeId } = stored;
    // The split lock again, now that nothing is awaited before the send,
    // and held until the daemon answered: a Split PR cannot lock the
    // worktree between this check and the run starting in the daemon.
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
    // A control the daemon received answers for itself; a variant cancel a
    // gate stopped first is still recorded, held paused.
    if (!variantCancel || sent) throw error;
    return {
      settled: await send(null),
      refusal: error instanceof Error ? error : new Error(String(error)),
    };
  } finally {
    releaseSplitStarts?.();
    admission?.release();
  }
}

/**
 * Whether a Resume that allows a stale no-op is stale for the stored run,
 * by the app's own rule (pipeline-resume-service): the run has ended, or
 * none of the reasons it answers is still active.
 */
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

/** Whether cancelling this variant of the stored run leaves it ready to go on. */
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
    // The daemon answers the cancel's own refusal.
    return false;
  }
}

/** A retry that reruns a run's failed work in place (CAN-9909). */
function isFailedOnlyRetry(control: PipelineControlRequest): boolean {
  return (
    control.operation === 'worker.pipeline.execution.retry' &&
    control.params.mode === 'failed_only'
  );
}

/** The runs a control is under way for (CAN-9910 S3). */
const controlling = new Set<string>();
const CONTROL_UNDER_WAY = 'Another control of this workflow run is under way.';

/**
 * What the app's own recovery controls check before a run goes on, applied
 * to a control the daemon carries out (CAN-9910 S3): a split-locked
 * worktree, a shared organization pipeline its project switched off, and
 * background execution policy, and BOTS-49's Bot folder guard. Every control
 * can make the run go on in its worktree, a resume included, so each is
 * refused while a Split PR holds that worktree. A variant cancel can resume
 * the run, so it is checked as a resume is.
 */
async function authorizeDaemonPipelineControl(
  control: PipelineControlRequest,
  state: ExecutionState,
): Promise<void> {
  // A run stored without a scope is a worktree run when it names one, as
  // the executor infers it.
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
  // BOTS-49: a run in a custom Bot's folder goes on only for an active Bot,
  // never through a link.
  await guardStoredBotPath(state.cwd);
  await authorizePipelineReplay(state);
}

/**
 * The secrets a daemon variant cancel brings for the resume it may start:
 * the run's bindings, redeemed now by this app, their owner, for this
 * control only (CAN-9910 S3).
 */
async function redeemVariantCancelSecrets(
  control: PipelineControlRequest,
  state: ExecutionState,
  signal: AbortSignal,
): Promise<Readonly<Record<string, string>>> {
  const bindings = await buildPipelineSecretBindings({
    workspaceId: state.project_id,
  });
  if (!bindings.length) return {};
  // Redeemed for the resume the cancel may start, under its own key.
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

/**
 * The daemon returns counts only. Keep scanning after individual failures
 * so startup can follow surviving executions before reporting the total.
 */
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

/**
 * Close local admission and pause app-dependent executions on their
 * respective hosts. Independent daemon runs continue after desktop quit.
 */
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
