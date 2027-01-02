import { access } from 'node:fs/promises';
import {
  assertScheduleLaunchAllowed,
  whenRollbackDisabledLoaded,
} from '../automations/schedule-fail-closed-hold';
import type { RedeemedExecutionSecrets } from '@canopy/core-runtime/node/execution-secrets';
import {
  pipelineCheckpointFailedError,
  pipelineControlFailedError,
  pipelineExecutionNotFoundError,
  pipelineLaunchUnavailableError,
  pipelineStartFailedError,
  type PipelineControlRequest,
  type PipelineExecutionObserver,
  type PipelineExecutionWorker,
} from '@canopy/core-runtime/node/pipeline';
import type {
  WorkerPipelineControlOutcome,
  WorkerPipelineExecution,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  cancelPipelineExecution,
  executePipeline,
  listExecutionSummaries,
  loadExecutionState,
  rerunPipelineExecution,
  resumePipeline,
  retryMatrixJobExecution,
  retryPipelineExecution,
  type ExecutionEvent,
  type ExecutionHandle,
  type ExecutionOptions,
  type StepOutputEvent,
} from '@canopy/execution-engine/node/pipelines/executor';
import {
  childExecutionIdsOf,
  executionStoreEntries,
  isExecutionCancellationRequested,
} from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import { supersedeInterruptedRuns } from '@canopy/execution-engine/node/pipelines/executor/interrupted-run-supersession';
import {
  cancelPausedExecutionState,
  createInitialState,
  isTerminalExecutionStatus,
} from '@canopy/execution-engine/node/pipelines/executor/pipeline-executor';
import { normalizePipeline } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import type {
  ExecutionState,
  Pipeline,
} from '@canopy/execution-engine/types/pipeline';
import {
  projectPipelineExecution,
  projectPipelineExecutionView,
} from '@canopy/execution-engine/node/pipelines/execution-projection';
import { listPipelineExecutionPage } from '@canopy/execution-engine/node/pipelines/execution-list';
import { getDaemonPipelineExecutionHandle } from './daemon-pipeline-execution';
import {
  PIPELINE_DAEMON_UNAVAILABLE_CODE,
  resolvePipelineDaemonRoute,
} from './daemon-pipeline-route-context';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  recordDaemonRoute,
  type DaemonRouteReason,
} from '../canopy-runtime/daemon-route-telemetry';
import {
  listUnsentPipelineCancels,
  removeUnsentPipelineCancel,
  saveUnsentPipelineCancel,
} from './unsent-pipeline-cancels';
import type { DaemonPipelineLaunch } from './daemon-pipeline-route';
import { PipelineControlUnconfirmedError } from './pipeline-control-unconfirmed';
import {
  finishPipelineExecutionTelemetry,
  startPipelineExecutionTelemetry,
} from './instrumentation';
export {
  definitionSourceOf,
  projectPipelineExecution,
} from '@canopy/execution-engine/node/pipelines/execution-projection';
import {
  getActiveExecutionHandle,
  getInProcessPipelineExecutionCount,
  pauseAllActivePipelineExecutions,
} from './pipeline-execution-registry';

export interface PipelineLaunch {
  readonly pipeline: Pipeline;
  readonly options: ExecutionOptions;
  readonly daemon?: DaemonPipelineLaunch;
}

export interface PipelineControlSettlement {
  readonly outcome: WorkerPipelineControlOutcome;
  readonly state: ExecutionState;
  readonly resumeAfterCancel?: true;
}

export type PipelineControlLaunch = (
  control: PipelineControlRequest,
  signal: AbortSignal,
  secrets: RedeemedExecutionSecrets,
) => Promise<PipelineControlSettlement>;

interface HostCapture {
  handle?: ExecutionHandle;
  state?: ExecutionState;
  error?: unknown;
}

interface CancelCapture extends HostCapture {
  readonly sequence: number;
}

interface Subscriber {
  readonly observer: PipelineExecutionObserver;
  readonly handles: Map<ExecutionHandle, () => void>;
}
const subscribers = new Map<string, Set<Subscriber>>();

function attachSubscriber(
  subscriber: Subscriber,
  handle: ExecutionHandle,
): void {
  if (subscriber.handles.has(handle) || !handle.addObservers) return;
  const { observer } = subscriber;
  subscriber.handles.set(
    handle,
    handle.addObservers({
      onEvent: (event) => {
        if (event.executionId !== handle.id) return;
        observer.onExecution(event.type, projectPipelineExecution(event.state));
      },
      onStepOutput: (event) => {
        if (event.executionId !== handle.id) return;
        observer.onOutput({
          jobId: event.jobId,
          stepId: event.stepId,
          attempt: event.attempt,
          ...(event.iteration !== undefined && { iteration: event.iteration }),
          stream: event.stream,
          text: event.data,
        });
      },
    }),
  );
}

const routed = new WeakSet<ExecutionHandle>();

function nestedSubscribers(executionId: string): Subscriber[] {
  return Array.from(subscribers.get(executionId) ?? []).filter((subscriber) =>
    Array.from(subscriber.handles.keys()).every(
      (own) => own.id !== executionId,
    ),
  );
}

function routeNestedRuns(handle: ExecutionHandle): void {
  if (routed.has(handle) || !handle.addObservers) return;
  routed.add(handle);
  handle.addObservers({
    onEvent: (event) => {
      if (event.executionId === handle.id) return;
      for (const { observer } of nestedSubscribers(event.executionId))
        observer.onExecution(event.type, projectPipelineExecution(event.state));
    },
    onStepOutput: (event) => {
      if (event.executionId === handle.id) return;
      for (const { observer } of nestedSubscribers(event.executionId))
        observer.onOutput({
          jobId: event.jobId,
          stepId: event.stepId,
          attempt: event.attempt,
          ...(event.iteration !== undefined && { iteration: event.iteration }),
          stream: event.stream,
          text: event.data,
        });
    },
  });
}

export function attachPipelineHandle(handle: ExecutionHandle): void {
  routeNestedRuns(handle);
  const cancel = cancelling.get(handle.id);
  if (cancel) cancel.resumed = handle;
  for (const subscriber of Array.from(subscribers.get(handle.id) ?? []))
    attachSubscriber(subscriber, handle);
}

export interface PipelineExecutionFanOut {
  onEvent(event: ExecutionEvent): void;
  onStepOutput(event: StepOutputEvent): void;
  onSettled(event: ExecutionEvent): void;
}

let fanOut: PipelineExecutionFanOut | null = null;

export function setPipelineExecutionFanOut(
  next: PipelineExecutionFanOut,
): void {
  fanOut = next;
}

const settledOutcomes = new Map<string, string>();
const SETTLED_OUTCOMES_MAX = 256;

function outcomeKey(state: ExecutionState): string {
  return `${state.status}:${state.completed_at ?? ''}`;
}

async function canonicalTerminalState(
  state: ExecutionState,
  executionsDir: string | undefined,
): Promise<ExecutionState> {
  const stored = await loadExecutionState(
    state.id,
    executionsDir ?? (await monitoredRuntime()).executionsDir,
  ).catch(() => null);
  return stored && TERMINAL_STATUSES.has(stored.status) ? stored : state;
}

function deliverSettled(event: ExecutionEvent): void {
  const key = outcomeKey(event.state);
  if (settledOutcomes.get(event.executionId) === key) return;
  settledOutcomes.delete(event.executionId);
  settledOutcomes.set(event.executionId, key);
  for (const id of Array.from(settledOutcomes.keys())) {
    if (settledOutcomes.size <= SETTLED_OUTCOMES_MAX) break;
    settledOutcomes.delete(id);
  }
  fanOut?.onSettled(event);
}

export interface SettledEventSource {
  readonly executionsDir?: string;
  readonly stored?: boolean;
}

export async function settlePipelineExecutionEvent(
  event: ExecutionEvent,
  source: SettledEventSource = {},
): Promise<void> {
  if (!TERMINAL_STATUSES.has(event.state.status)) {
    if (event.type === 'execution.paused') fanOut?.onSettled(event);
    return;
  }
  if (source.stored) {
    deliverSettled(event);
    return;
  }
  const state = await canonicalTerminalState(event.state, source.executionsDir);
  deliverSettled(state === event.state ? event : { ...event, state });
}

export function deliverDaemonPipelineEvent(
  event: ExecutionEvent,
  source: SettledEventSource,
): void {
  deliverEvent(event, source);
}

export function deliverDaemonPipelineOutput(event: StepOutputEvent): void {
  try {
    fanOut?.onStepOutput(event);
  } catch {}
}

function deliverEvent(event: ExecutionEvent, source: SettledEventSource): void {
  try {
    fanOut?.onEvent(event);
  } catch {}
  void settlePipelineExecutionEvent(event, source).catch(() => undefined);
}

function withFanOut<
  Options extends Pick<
    ExecutionOptions,
    'onEvent' | 'onStepOutput' | 'runtime'
  >,
>(options: Options): Options {
  const { onEvent, onStepOutput } = options;
  const executionsDir = options.runtime.executionsDir;
  return {
    ...options,
    onEvent: (event) => {
      deliverEvent(event, { executionsDir });
      onEvent?.(event);
    },
    onStepOutput: (event) => {
      try {
        fanOut?.onStepOutput(event);
      } catch {}
      onStepOutput?.(event);
    },
  };
}

export const pipelineExecutorControls = {
  resume: (
    executionId: string,
    options: Parameters<typeof resumePipeline>[1],
  ): ReturnType<typeof resumePipeline> =>
    resumePipeline(executionId, withFanOut(options)),
  retry: (
    executionId: string,
    options: Parameters<typeof retryPipelineExecution>[1],
  ): ReturnType<typeof retryPipelineExecution> =>
    retryPipelineExecution(executionId, withFanOut(options)),
  retryMatrixJob: (
    request: Parameters<typeof retryMatrixJobExecution>[0],
    options: Parameters<typeof retryMatrixJobExecution>[1],
  ): ReturnType<typeof retryMatrixJobExecution> =>
    retryMatrixJobExecution(request, withFanOut(options)),
  rerun: (
    executionId: string,
    options: Parameters<typeof rerunPipelineExecution>[1],
  ): ReturnType<typeof rerunPipelineExecution> =>
    rerunPipelineExecution(executionId, withFanOut(options)),
};

function cancelEventType(
  status: ExecutionState['status'],
): ExecutionEvent['type'] | null {
  if (status === 'cancelled') return 'execution.cancelled';
  return status === 'success' || status === 'failure'
    ? 'execution.updated'
    : null;
}

function broadcastCancel(state: ExecutionState): void {
  const type = cancelEventType(state.status);
  if (type === null) return;
  deliverEvent(
    {
      executionId: state.id,
      type,
      state,
      timestamp: new Date().toISOString(),
    },
    { stored: true },
  );
}

function notifySubscribers(executionId: string, state: ExecutionState): void {
  const listening = Array.from(subscribers.get(executionId) ?? []);
  if (listening.length === 0 || !TERMINAL_STATUSES.has(state.status)) return;
  try {
    const execution = projectPipelineExecution(state);
    for (const { observer } of listening)
      observer.onExecution('execution.cancelled', execution);
  } catch {
    return;
  }
}

const launches = new Map<string, PipelineLaunch>();
const captures = new Map<string, HostCapture>();
interface CancelInFlight {
  readonly sequence: number;
  readonly capture: Promise<CancelCapture>;
  resumed?: ExecutionHandle;
}
const cancelling = new Map<string, CancelInFlight>();
const cancelsAsked = new Set<{ readonly executionId: string }>();
const cancelled = new Map<string, CancelCapture>();
const CANCEL_CAPTURES_MAX = 256;
let cancelSequence = 0;
const started = new Map<string, ExecutionHandle>();

const daemonStarts = new Map<string, AbortController>();

export function stopUnsentPipelineStart(executionId: string): void {
  daemonStarts.get(executionId)?.abort();
}

export function holdUnsentPipelineStart(executionId: string): {
  readonly signal: AbortSignal;
  release(): void;
} {
  const stop = new AbortController();
  daemonStarts.set(executionId, stop);
  return {
    signal: stop.signal,
    release: (): void => {
      if (daemonStarts.get(executionId) === stop)
        daemonStarts.delete(executionId);
    },
  };
}

export function cancelledUnstartedExecution(
  pipeline: Pipeline,
  options: ExecutionOptions,
  executionId: string,
): ExecutionState {
  return cancelPausedExecutionState(
    createInitialState(normalizePipeline(pipeline), options, executionId),
  );
}

function liveHandle(executionId: string): ExecutionHandle | undefined {
  return (
    getActiveExecutionHandle(executionId) ??
    started.get(executionId) ??
    getDaemonPipelineExecutionHandle(executionId)
  );
}

export function stagePipelineLaunch(
  executionId: string,
  launch: PipelineLaunch,
): { take(): HostCapture } {
  launches.set(executionId, launch);
  captures.delete(executionId);
  return {
    take: (): HostCapture => {
      launches.delete(executionId);
      const capture = captures.get(executionId) ?? {};
      captures.delete(executionId);
      return capture;
    },
  };
}

const controlLaunches = new Map<string, PipelineControlLaunch>();
interface ControlCapture {
  settlement?: PipelineControlSettlement;
  error?: unknown;
}
const controlCaptures = new Map<string, ControlCapture>();

export function stagePipelineControl(
  requestId: string,
  launch: PipelineControlLaunch,
): { take(): ControlCapture } {
  controlLaunches.set(requestId, launch);
  controlCaptures.delete(requestId);
  return {
    take: (): ControlCapture => {
      controlLaunches.delete(requestId);
      const capture = controlCaptures.get(requestId) ?? {};
      controlCaptures.delete(requestId);
      return capture;
    },
  };
}

interface RecoveryCapture {
  error?: unknown;
}
const recoveryCaptures = new Map<string, RecoveryCapture>();

export function takePipelineRecoveryCapture(
  requestId: string,
): RecoveryCapture {
  const capture = recoveryCaptures.get(requestId) ?? {};
  recoveryCaptures.delete(requestId);
  return capture;
}

export async function pipelineExecutionFolder(
  executionId: string,
): Promise<string> {
  const { executionsDir } = await monitoredRuntime();
  return executionStoreEntries(executionId, executionsDir).directory;
}

export async function readStoredPipelineExecution(
  executionId: string,
): Promise<ExecutionState | null> {
  return loadExecutionState(
    executionId,
    (await monitoredRuntime()).executionsDir,
  );
}

export function holdPipelineCancelAsked(executionId: string): () => void {
  const asked = { executionId };
  cancelsAsked.add(asked);
  return (): void => {
    cancelsAsked.delete(asked);
  };
}

export function isPipelineCancelAsked(executionId: string): boolean {
  return (
    cancelling.has(executionId) ||
    [...cancelsAsked].some((asked) => asked.executionId === executionId)
  );
}

export async function isPipelineCancelRequested(
  executionId: string,
): Promise<boolean> {
  if (
    isPipelineCancelAsked(executionId) ||
    (await listUnsentPipelineCancels()).includes(executionId)
  )
    return true;
  const { executionsDir } = await monitoredRuntime();
  return isExecutionCancellationRequested(executionId, executionsDir);
}

export async function listPausedPipelineExecutions(): Promise<
  ExecutionState[]
> {
  const { executionsDir } = await monitoredRuntime();
  const paused: ExecutionState[] = [];
  for (const summary of await listExecutionSummaries(executionsDir)) {
    if (summary.status !== 'paused') continue;
    const state = await loadExecutionState(summary.id, executionsDir);
    if (state?.status === 'paused' && !state.parent_execution_id)
      paused.push(state);
  }
  return paused;
}

export function pipelineCancelMark(executionId: string): number {
  const inFlight = cancelling.get(executionId);
  return inFlight === undefined ? cancelSequence : inFlight.sequence - 1;
}

const CANCEL_SETTLE_LIMIT_MS = 600_000;

export async function waitForPipelineCancel(
  executionId: string,
): Promise<void> {
  const capture = cancelling.get(executionId)?.capture;
  if (!capture) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, CANCEL_SETTLE_LIMIT_MS);
  });
  const settled = capture.then(
    () => undefined,
    () => undefined,
  );
  await Promise.race([settled, limit]);
  clearTimeout(timer);
}

export function readPipelineCancelCapture(
  executionId: string,
  mark: number,
): HostCapture {
  const capture = cancelled.get(executionId);
  return capture !== undefined && capture.sequence > mark ? capture : {};
}

function runCancel(executionId: string): Promise<CancelCapture> {
  const existing = cancelling.get(executionId);
  if (existing) return existing.capture;
  cancelSequence += 1;
  const sequence = cancelSequence;
  const own = ownHandle(executionId);
  const pending = cancelExecution(executionId, own).then(
    (state): CancelCapture => ({ sequence, state }),
    (error: unknown): CancelCapture => ({ sequence, error }),
  );
  const settled = pending.then(async (capture) => {
    const reported = own !== undefined && sawEnd(own);
    if (reported) await own.waitForCompletion().catch(() => undefined);
    cancelling.delete(executionId);
    cancelled.delete(executionId);
    cancelled.set(executionId, capture);
    if (capture.state && !reported) reportCancelled(capture.state);
    for (const key of Array.from(cancelled.keys())) {
      if (cancelled.size <= CANCEL_CAPTURES_MAX) break;
      cancelled.delete(key);
    }
    return capture;
  });
  cancelling.set(executionId, { sequence, capture: settled });
  return settled;
}

const TERMINAL_STATUSES: ReadonlySet<ExecutionState['status']> = new Set<
  ExecutionState['status']
>(['success', 'failure', 'cancelled']);

async function currentState(
  executionId: string,
  executionsDir: string,
): Promise<ExecutionState | null> {
  const stored = await loadExecutionState(executionId, executionsDir);
  return stored && TERMINAL_STATUSES.has(stored.status)
    ? stored
    : (liveHandle(executionId)?.getState() ?? stored);
}

async function monitoredRuntime(): Promise<ExecutionOptions['runtime']> {
  const [{ createElectronExecutionRuntime }, { getResourceMonitorService }] =
    await Promise.all([
      import('./execution-runtime'),
      import('../resource-monitor'),
    ]);
  const runtime = createElectronExecutionRuntime();
  runtime.resourceMonitor = getResourceMonitorService();
  return runtime;
}

const CANCEL_REASONS = [
  'served',
  'cancelled_in_app',
] as const satisfies readonly DaemonRouteReason<'workflow_controls'>[];
type CancelReason = (typeof CANCEL_REASONS)[number];
type NoteCancelled = (
  before: ExecutionState['status'],
  after: ExecutionState['status'],
  reason: CancelReason,
) => void;

const cancelCounts = new Map<string, { open: number; strongest: number }>();

async function countingCancel<T>(
  executionId: string,
  work: (noteCancelled: NoteCancelled) => Promise<T>,
): Promise<T> {
  const count = cancelCounts.get(executionId) ?? { open: 0, strongest: -1 };
  count.open += 1;
  cancelCounts.set(executionId, count);
  try {
    return await work((before, after, reason) => {
      if (!TERMINAL_STATUSES.has(before) && after === 'cancelled')
        count.strongest = Math.max(
          count.strongest,
          CANCEL_REASONS.indexOf(reason),
        );
    });
  } finally {
    count.open -= 1;
    if (count.open === 0) {
      cancelCounts.delete(executionId);
      const reason = CANCEL_REASONS[count.strongest];
      if (reason) void recordDaemonRunCancel(executionId, reason);
    }
  }
}

async function recordDaemonRunCancel(
  executionId: string,
  reason: CancelReason,
): Promise<void> {
  try {
    const { executionsDir } = await monitoredRuntime();
    const { readDaemonRunMark } = await resolvePipelineDaemonRoute();
    if (await readDaemonRunMark(executionsDir, executionId))
      recordDaemonRoute('workflow_controls', reason);
  } catch {}
}

async function drainInDaemon(
  executionId: string,
  noteCancelled: NoteCancelled,
): Promise<WorkerPipelineExecution> {
  const { cancelPipelineInDaemon } = await resolvePipelineDaemonRoute();
  const own = ownHandle(executionId);
  const before = await readStoredPipelineExecution(executionId).catch(
    () => null,
  );
  const ended = await cancelPipelineInDaemon(executionId, 'drain');
  if (before) noteCancelled(before.status, ended.status, endedBy(own));
  return ended;
}

function ownHandle(executionId: string): ExecutionHandle | undefined {
  return getDaemonPipelineExecutionHandle(executionId)
    ? undefined
    : (getActiveExecutionHandle(executionId) ?? started.get(executionId));
}

function sawEnd(own: ExecutionHandle): boolean {
  return TERMINAL_STATUSES.has(own.getState().status);
}

function endedBy(own: ExecutionHandle | undefined): CancelReason {
  return own && sawEnd(own) ? 'cancelled_in_app' : 'served';
}

function isExecutedHere(state: ExecutionState): boolean {
  if (getDaemonPipelineExecutionHandle(state.id)) return false;
  return (
    ownHandle(state.id) !== undefined ||
    ((state.status === 'running' || state.status === 'pending') &&
      state.owner_pid === process.pid)
  );
}

function isWaiting(state: ExecutionState): boolean {
  return state.status === 'paused' || state.status === 'pending';
}

function recordDaemonEnd(before: ExecutionState, ended: ExecutionState): void {
  startPipelineExecutionTelemetry(before);
  finishPipelineExecutionTelemetry(ended);
}

const UNSENT_CANCEL_RETRY_MS = 60_000;
export const PIPELINE_CANCEL_WAITING_MESSAGE =
  'The background service is unavailable, so this workflow run is still going. The app will stop it once the service is back.';
export const PIPELINE_PAUSED_CANCEL_WAITING_MESSAGE =
  'The background service is unavailable, so this workflow run is not cancelled yet. The app will cancel it once the service is back.';
export const PIPELINE_CONTROL_CANCEL_WAITING_MESSAGE =
  'This workflow run is still waiting to be stopped. The app stops it once the background service is back.';

let unsentTimer: ReturnType<typeof setTimeout> | undefined;
let watchingDaemon = false;

function sendUnsentCancelsLater(): void {
  if (unsentTimer === undefined) {
    unsentTimer = setTimeout(() => {
      unsentTimer = undefined;
      void sendUnsentPipelineCancels();
    }, UNSENT_CANCEL_RETRY_MS);
    unsentTimer.unref?.();
  }
  if (watchingDaemon) return;
  watchingDaemon = true;
  void import('../canopy-runtime/electron-daemon-access')
    .then(({ onElectronDaemonLeaseActive }) =>
      onElectronDaemonLeaseActive(() => void sendUnsentPipelineCancels()),
    )
    .catch(() => {
      watchingDaemon = false;
    });
}

export async function sendUnsentPipelineCancels(): Promise<void> {
  const waiting = await listUnsentPipelineCancels().catch((error: unknown) => {
    noteUnsentCancel(error);
    return [];
  });
  if (waiting.length === 0) return;
  sendUnsentCancelsLater();
  await Promise.all(waiting.map((executionId) => runCancel(executionId)));
}

function noteUnsentCancel(error: unknown): void {
  logMainProcessWarn('A waiting workflow cancel could not be read or saved', {
    error:
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error),
  });
}

async function waitingCancelsAround(executionId: string): Promise<string[]> {
  const waiting = new Set(await listUnsentPipelineCancels());
  if (waiting.size === 0) return [];
  const { executionsDir } = await monitoredRuntime();
  const related = new Set([executionId]);
  const read = (id: string): Promise<ExecutionState | null> =>
    loadExecutionState(id, executionsDir).catch(() => null);
  const stored = await read(executionId);
  if (stored)
    for (const child of await unfinishedDescendants(stored, executionsDir))
      related.add(child.id);
  let parent = stored?.parent_execution_id;
  while (parent !== undefined && !related.has(parent)) {
    related.add(parent);
    parent = (await read(parent))?.parent_execution_id;
  }
  return Array.from(related).filter((id) => waiting.has(id));
}

export async function clearPipelineCancelsForControl(
  executionId: string,
): Promise<void> {
  await waitForPipelineCancel(executionId);
  if (cancelling.has(executionId))
    throw new Error('The workflow run is still stopping. Try again.');
  for (const waiting of await waitingCancelsAround(executionId))
    await runCancel(waiting);
  if ((await waitingCancelsAround(executionId)).length > 0)
    throw new Error(PIPELINE_CONTROL_CANCEL_WAITING_MESSAGE);
}

function isDaemonUnavailable(error: unknown): error is CanopyOperationError {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === PIPELINE_DAEMON_UNAVAILABLE_CODE
  );
}

async function waitingCancelMessage(
  executionId: string,
  own: ExecutionHandle | undefined,
  executionsDir: string,
): Promise<string | null> {
  const state =
    own?.getState() ?? (await loadExecutionState(executionId, executionsDir));
  if (!state || TERMINAL_STATUSES.has(state.status)) return null;
  if (isWaiting(state)) return PIPELINE_PAUSED_CANCEL_WAITING_MESSAGE;
  const { isExecutedElsewhere } = await resolvePipelineDaemonRoute();
  return own || isExecutedHere(state) || isExecutedElsewhere(state)
    ? PIPELINE_CANCEL_WAITING_MESSAGE
    : PIPELINE_PAUSED_CANCEL_WAITING_MESSAGE;
}

async function cancelExecution(
  executionId: string,
  own: ExecutionHandle | undefined,
): Promise<ExecutionState> {
  const { executionsDir } = await monitoredRuntime();
  const restoreLedgerAgents = await retireLedgerAgents(
    executionId,
    executionsDir,
  );
  try {
    return await countingCancel(executionId, (noteCancelled) =>
      settleCancel(executionId, own, executionsDir, noteCancelled),
    );
  } catch (error) {
    await restoreLedgerAgents();
    if (isDaemonUnavailable(error)) {
      const message = await waitingCancelMessage(
        executionId,
        own,
        executionsDir,
      ).catch(() => null);
      if (message !== null) {
        await saveUnsentPipelineCancel(executionId).catch(
          (saveError: unknown) => {
            noteUnsentCancel(saveError);
            throw error;
          },
        );
        sendUnsentCancelsLater();
        throw new CanopyOperationError({ ...error.payload, message }, error);
      }
    }
    throw error;
  }
}

async function confirmCancelSent(executionId: string): Promise<void> {
  await removeUnsentPipelineCancel(executionId).catch(noteUnsentCancel);
}

async function settleCancel(
  executionId: string,
  own: ExecutionHandle | undefined,
  executionsDir: string,
  noteCancelled: NoteCancelled,
): Promise<ExecutionState> {
  const { cancelPipelineInDaemon } = await resolvePipelineDaemonRoute();
  if (own)
    void import('./daemon-pipeline-owner')
      .then((owner) => owner.ensureDaemonPipelineOwnerSettlement())
      .catch(() => undefined);
  let before: ExecutionState | null;
  try {
    before = await loadExecutionState(executionId, executionsDir);
  } catch (error) {
    if (own) await cancelPipelineInDaemon(executionId, 'finalize');
    throw error;
  }
  if (!before) {
    const gone = new Error(`Execution "${executionId}" not found`);
    if (!(await listUnsentPipelineCancels()).includes(executionId)) throw gone;
    try {
      await cancelPipelineInDaemon(executionId, 'finalize');
    } catch (error) {
      if (
        !(error instanceof CanopyOperationError) ||
        error.payload.code !== 'worker.pipeline.executionNotFound'
      )
        throw error;
    }
    await confirmCancelSent(executionId);
    throw gone;
  }
  const wasFollowed =
    getDaemonPipelineExecutionHandle(executionId) !== undefined;
  const unfinished = await unfinishedDescendants(before, executionsDir);
  let failure: { readonly error: unknown } | undefined;
  try {
    await cancelPipelineInDaemon(executionId, 'finalize');
  } catch (error) {
    failure = { error };
  }
  const stored = await loadExecutionState(executionId, executionsDir);
  if (!stored) throw new Error(`Execution "${executionId}" not found`);
  if (!TERMINAL_STATUSES.has(stored.status)) {
    if (failure) throw failure.error;
    if (isExecutedHere(stored))
      throw new Error('The workflow run is still stopping. Try again.');
    return stored;
  }
  if (!failure) await confirmCancelSent(executionId);
  const followed =
    wasFollowed || cancelling.get(executionId)?.resumed !== undefined;
  const endedPaused = own
    ? own.getState().status === 'paused'
    : isWaiting(before);
  if (stored.status === 'cancelled' && !followed && endedPaused)
    recordDaemonEnd(before, stored);
  for (const child of unfinished) {
    if (getDaemonPipelineExecutionHandle(child.id)) continue;
    if (own && sawEnd(own) && !isWaiting(child)) continue;
    await cancelling.get(child.id)?.capture;
    const ended = await loadExecutionState(child.id, executionsDir).catch(
      () => null,
    );
    if (ended?.status !== 'cancelled') continue;
    if (settledOutcomes.get(child.id) === outcomeKey(ended)) continue;
    if (!followed && (isWaiting(child) || (own && endedPaused)))
      recordDaemonEnd(child, ended);
    reportCancelled(ended);
  }
  const reason = endedBy(own);
  if (!failure || reason !== 'served')
    noteCancelled(before.status, stored.status, reason);
  return stored;
}

export type PipelineRunEndOutcome =
  | 'ended'
  | 'not_executed_here'
  | 'still_running';

export async function endPipelineRunForDaemon(
  executionId: string,
): Promise<PipelineRunEndOutcome> {
  const runtime = await monitoredRuntime();
  const { executionsDir } = runtime;
  const stored = await loadExecutionState(executionId, executionsDir);
  if (stored && TERMINAL_STATUSES.has(stored.status)) return 'ended';
  if (!stored || !isExecutedHere(stored)) return 'not_executed_here';
  const { cancellation } = executionStoreEntries(executionId, executionsDir);
  const asked = await access(cancellation).then(
    () => true,
    () => false,
  );
  if (!asked) return 'not_executed_here';
  const ended = await countingCancel(executionId, async (noteCancelled) => {
    const state = await cancelPipelineExecution(executionId, runtime, {
      windowElapsed: true,
      onDescendantSettled: reportCancelled,
    });
    noteCancelled(stored.status, state.status, 'cancelled_in_app');
    return state;
  });
  if (!TERMINAL_STATUSES.has(ended.status)) return 'still_running';
  if (!cancelling.has(executionId)) reportCancelled(ended);
  return 'ended';
}

function reportCancelled(state: ExecutionState): void {
  notifySubscribers(state.id, state);
  broadcastCancel(state);
}

async function retireLedgerAgents(
  executionId: string,
  executionsDir: string,
): Promise<() => Promise<void>> {
  const { getLedgerPipelineAgentOwners, retireLedgerPipelineExecutionTree } =
    await import('@canopy/core-runtime/node/ledger/pipeline-agent-owners');
  const owners = getLedgerPipelineAgentOwners();
  const agents = owners.snapshot();
  await retireLedgerPipelineExecutionTree(executionId, async (id) => {
    const state = await loadExecutionState(id, executionsDir);
    return state === null ? [] : childExecutionIdsOf(state);
  });
  const retired = agents.filter(
    (agent) => owners.find(agent.agentSessionId) === undefined,
  );
  return async () => {
    for (const agent of retired) {
      const state = await loadExecutionState(
        agent.executionId,
        executionsDir,
      ).catch(() => null);
      if (
        (state?.status === 'paused' || state?.status === 'running') &&
        state.jobs[agent.jobId]?.status === 'paused' &&
        owners.find(agent.agentSessionId) === undefined
      )
        owners.notePaused(agent);
    }
  };
}

async function unfinishedDescendants(
  parent: ExecutionState,
  executionsDir: string,
  seen: Set<string> = new Set([parent.id]),
): Promise<ExecutionState[]> {
  const unfinished: ExecutionState[] = [];
  for (const childId of childExecutionIdsOf(parent)) {
    if (seen.has(childId)) continue;
    seen.add(childId);
    const child = await loadExecutionState(childId, executionsDir).catch(
      (error: unknown) => {
        logMainProcessWarn('A child run could not be read before a cancel', {
          executionId: childId,
          error:
            error instanceof Error
              ? `${error.name}: ${error.message}`
              : String(error),
        });
        return null;
      },
    );
    if (
      child?.parent_execution_id !== parent.id ||
      isTerminalExecutionStatus(child.status)
    )
      continue;
    unfinished.push(child);
    unfinished.push(
      ...(await unfinishedDescendants(child, executionsDir, seen)),
    );
  }
  return unfinished;
}

function supersedeAfterStart(state: ExecutionState): void {
  if (
    TERMINAL_STATUSES.has(state.status) ||
    state.pipeline_snapshot.interrupted_runs !== 'supersede' ||
    state.parent_execution_id !== undefined
  )
    return;
  void (async (): Promise<void> => {
    const { retireLedgerPipelineExecutionTree } =
      await import('@canopy/core-runtime/node/ledger/pipeline-agent-owners');
    const settled = await supersedeInterruptedRuns(
      state,
      await monitoredRuntime(),
      {
        beforeSettle: (executionId) =>
          retireLedgerPipelineExecutionTree(executionId, () =>
            Promise.resolve([]),
          ),
        onRunFailed: (executionId, error) => {
          logMainProcessWarn('An interrupted run could not be superseded', {
            executionId,
            supersededBy: state.id,
            error:
              error instanceof Error
                ? `${error.name}: ${error.message}`
                : String(error),
          });
        },
      },
    );
    for (const superseded of settled) {
      notifySubscribers(superseded.id, superseded);
      broadcastCancel(superseded);
    }
  })().catch((error: unknown) => {
    logMainProcessWarn('Earlier interrupted runs could not be superseded', {
      executionId: state.id,
      error:
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error),
    });
  });
}

export const desktopPipelineWorker: PipelineExecutionWorker = {
  async start(params, signal, secrets, _execution) {
    void _execution;
    const launch = launches.get(params.executionId);
    if (!launch) throw pipelineLaunchUnavailableError();
    launches.delete(params.executionId);
    const capture: HostCapture = {};
    captures.set(params.executionId, capture);
    let handle: ExecutionHandle;
    if (launch.daemon) {
      const stop = holdUnsentPipelineStart(params.executionId);
      try {
        handle = await (
          await resolvePipelineDaemonRoute()
        ).startPipelineInDaemon({
          params,
          launch: launch.daemon,
          secrets,
          options: launch.options,
          signal: AbortSignal.any([signal, stop.signal]),
        });
      } catch (error) {
        capture.error = error;
        throw error instanceof CanopyOperationError
          ? error
          : pipelineStartFailedError(error);
      } finally {
        stop.release();
      }
      capture.handle = handle;
      attachPipelineHandle(handle);
      if (!signal.aborted) supersedeAfterStart(handle.getState());
      return projectPipelineExecution(handle.getState());
    }
    try {
      await whenRollbackDisabledLoaded();
      const admitStart = (): void => {
        assertScheduleLaunchAllowed(
          launch.options.initiator,
          launch.options.pipelinePreferenceLocator?.type === 'file'
            ? undefined
            : launch.options.pipelineId,
        );
        launch.options.admitStart?.();
      };
      admitStart();
      handle = await executePipeline(
        launch.pipeline,
        withFanOut({
          ...launch.options,
          admitStart,
          secretEnv: Object.keys(secrets.env).length ? secrets.env : undefined,
        }),
      );
    } catch (error) {
      capture.error = error;
      throw pipelineStartFailedError(error);
    }
    capture.handle = handle;
    attachPipelineHandle(handle);
    if (signal.aborted) void handle.cancel().catch(() => undefined);
    const state = handle.getState();
    if (!TERMINAL_STATUSES.has(state.status) && handle.addObservers) {
      started.set(params.executionId, handle);
      const release = handle.addObservers({
        onEvent: (event) => {
          if (event.state.status === 'running') return;
          release();
          if (started.get(params.executionId) === handle)
            started.delete(params.executionId);
        },
      });
    }
    if (!signal.aborted) supersedeAfterStart(state);
    return projectPipelineExecution(state);
  },
  async control(request, signal, secrets) {
    const { requestId, executionId } = request.params;
    const prepared = controlLaunches.get(requestId);
    if (!prepared) throw pipelineLaunchUnavailableError();
    controlLaunches.delete(requestId);
    const capture: ControlCapture = {};
    controlCaptures.set(requestId, capture);
    if (signal.aborted) {
      capture.error = new Error('The workflow control was cancelled.');
      throw pipelineControlFailedError(capture.error);
    }
    let settlement: PipelineControlSettlement;
    try {
      settlement = await prepared(request, signal, secrets);
    } catch (error) {
      capture.error = error;
      if (
        error instanceof Error &&
        error.message === `Execution "${executionId}" not found`
      )
        throw pipelineExecutionNotFoundError();
      throw error instanceof PipelineControlUnconfirmedError
        ? error
        : pipelineControlFailedError(error);
    }
    capture.settlement = settlement;
    if (signal.aborted && settlement.outcome === 'started')
      void getActiveExecutionHandle(settlement.state.id)
        ?.cancel()
        .catch(() => undefined);
    return {
      outcome: settlement.outcome,
      execution: projectPipelineExecution(settlement.state),
    };
  },
  async sweep(params) {
    return (await import('./daemon-pipeline-owner')).sweepInDaemon(params);
  },
  async checkpoint({ requestId }) {
    const localCount = getInProcessPipelineExecutionCount();
    const [local, daemon] = await Promise.allSettled([
      pauseAllActivePipelineExecutions(),
      import('./daemon-pipeline-owner').then(({ checkpointInDaemon }) =>
        checkpointInDaemon(requestId),
      ),
    ]);
    if (local.status === 'fulfilled' && daemon.status === 'fulfilled')
      return { checkpointedCount: localCount + daemon.value.checkpointedCount };
    const error: unknown =
      local.status === 'rejected'
        ? local.reason
        : daemon.status === 'rejected'
          ? daemon.reason
          : undefined;
    recoveryCaptures.set(requestId, { error });
    throw pipelineCheckpointFailedError(error);
  },
  async get(executionId) {
    const state = await currentState(
      executionId,
      (await monitoredRuntime()).executionsDir,
    );
    return state === null ? null : projectPipelineExecution(state);
  },
  async inspect(executionId) {
    const state = await currentState(
      executionId,
      (await monitoredRuntime()).executionsDir,
    );
    return state === null
      ? null
      : projectPipelineExecutionView(state, { detail: true });
  },
  async list(query) {
    const { executionsDir } = await monitoredRuntime();
    return listPipelineExecutionPage(
      await listExecutionSummaries(executionsDir),
      (executionId) => currentState(executionId, executionsDir),
      query,
    );
  },
  async cancel(executionId, mode) {
    if (mode === 'drain')
      return countingCancel(executionId, (noteCancelled) =>
        drainInDaemon(executionId, noteCancelled),
      );
    const capture = await runCancel(executionId);
    if (capture.state) return projectPipelineExecution(capture.state);
    const { error } = capture;
    if (
      error instanceof Error &&
      error.message === `Execution "${executionId}" not found`
    )
      throw pipelineExecutionNotFoundError();
    throw error instanceof Error
      ? error
      : new Error('The workflow run could not be cancelled.');
  },
  observe(executionId, observer: PipelineExecutionObserver) {
    const subscriber: Subscriber = { observer, handles: new Map() };
    const set = subscribers.get(executionId) ?? new Set<Subscriber>();
    set.add(subscriber);
    subscribers.set(executionId, set);
    const handle = liveHandle(executionId);
    if (handle) attachSubscriber(subscriber, handle);
    return (): void => {
      for (const detach of Array.from(subscriber.handles.values())) detach();
      subscriber.handles.clear();
      set.delete(subscriber);
      if (set.size === 0 && subscribers.get(executionId) === set)
        subscribers.delete(executionId);
    };
  },
};
