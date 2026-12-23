import {
  toCanopyClientError,
  type CanopyClientStreamHandle,
} from '@canopy/core-client';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  isWorkerPipelineHostWithdrawal,
  isWorkerPipelineOwnerScope,
  type CanopyHostExecution,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostRequestsItem,
  type WorkerPipelineHostResult,
  type WorkerPipelineOwnerScope,
  type WorkerPipelineRecoverySweepParams,
  type WorkerPipelineRecoverySweepResult,
  type WorkerPipelineRecoveryCheckpointResult,
  type WorkerPipelineAdvisorRunResult,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  applyPortableHostRequest,
  type PortableHostRunContext,
} from '@canopy/desktop-shared/node/pipelines/host-request-apply';
import type { PipelineHostActions } from '@canopy/execution-engine/node/pipelines/executor/types';
import { portableOwner } from '@canopy/execution-engine/node/pipelines/host-request-portable';
import {
  disposeDaemonPipelineOwner,
  ensureDaemonAgentOwnerSettlement,
  getDaemonPipelineOwnerClient,
  isDaemonOwnerUnavailable,
  type ElectronDaemonOwnerClient,
} from '../canopy-runtime/electron-daemon-owner';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import {
  DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
  DESKTOP_PIPELINE_DEFINITIONS_CLIENT_INSTANCE_ID,
} from '../canopy-runtime/daemon-owner-identity';
import { logMainProcessError } from '../lib/main-process-logging';
import {
  getDaemonPipelineExecutionHandle,
  hasOwnerBoundDaemonPipelineRuns,
} from './daemon-pipeline-execution';

/*
 * Electron main settles the host requests of the daemon it spawned
 * (CAN-5771) over its one owner subscription: each host step of a run main
 * follows is applied with the desktop host of the run's start. This is the
 * only owner subscription in main; CAN-5095's owner requests route through
 * it too, because the daemon keeps one and a second would replace the first.
 */

export async function cancelQueuedPipelineInDaemon(
  operationId: string,
  queueId: string,
): Promise<boolean> {
  const client = await getDaemonPipelineOwnerClient();
  const result = await client.instruction(
    'core.pipeline.execution.queued.cancel',
    {
      operationId,
      queueId,
    },
  );
  return result.cancelled;
}

export async function sweepInDaemon(
  params: WorkerPipelineRecoverySweepParams,
): Promise<WorkerPipelineRecoverySweepResult> {
  const client = await getDaemonPipelineOwnerClient();
  return client.instruction('worker.pipeline.recovery.sweep', params, {
    metadata: { idempotencyKey: params.requestId },
  });
}

/** Why a Workflow Advisor turn did or did not reach the daemon. */
export type DaemonPipelineAdvisorRunOutcome =
  | { readonly served: true; readonly data: WorkerPipelineAdvisorRunResult }
  | { readonly served: false };

/**
 * Asks core-daemon, the advisor snapshot's writer, for one Workflow Advisor
 * turn over main's owner session (CAN-9910 run-advisor S1). Only the proven
 * owner holds `worker.pipeline.host`, so only main names the run's work
 * owner. Not served when this process is not the daemon's owner, the daemon
 * is unreachable, or it serves no `worker.pipeline.advisor.run`. A reached
 * daemon's refusal is the answer. Never resent: a resend after the turn
 * ended would start another one.
 */
export async function runPipelineAdvisorInDaemon(
  executionId: string,
  workOwner: WorkOwner,
): Promise<DaemonPipelineAdvisorRunOutcome> {
  let client: ElectronDaemonOwnerClient;
  try {
    client = await getDaemonPipelineOwnerClient();
  } catch (error) {
    if (isDaemonOwnerUnavailable(error) || daemonUnreachableReason(error))
      return { served: false };
    throw error;
  }
  if (!client.manifest.has('operations', 'worker.pipeline.advisor.run'))
    return { served: false };
  // The turn's helper asks this owner for its model policy and route on the
  // agent owner subscription; open it first, as every daemon helper request
  // does, so the first turn is not refused for want of an owner.
  try {
    await ensureDaemonAgentOwnerSettlement(() => true, { forHelper: true });
  } catch (error) {
    if (isDaemonOwnerUnavailable(error) || daemonUnreachableReason(error))
      return { served: false };
    throw toCanopyClientError(error);
  }
  try {
    return {
      served: true,
      data: await client.instruction('worker.pipeline.advisor.run', {
        executionId,
        workOwner,
      }),
    };
  } catch (error) {
    throw toCanopyClientError(error);
  }
}

/**
 * Desktop quit's one total budget for the daemon checkpoint: reaching the
 * owner session, the daemon's admission join and its pause together. The
 * ledger settlement after it keeps its own bounded window.
 */
export const DAEMON_PIPELINE_CHECKPOINT_BUDGET_MS = 10_000;

/**
 * Fails once the budget passes without a reply, so quit records no clean-quit
 * window and never waits on the daemon. The call keeps its idempotency key
 * and is abandoned at the same deadline, so a late reply is harmless.
 */
export async function checkpointInDaemon(
  requestId: string,
): Promise<WorkerPipelineRecoveryCheckpointResult> {
  const deadlineAt = Date.now() + DAEMON_PIPELINE_CHECKPOINT_BUDGET_MS;
  const call = (async (): Promise<WorkerPipelineRecoveryCheckpointResult> => {
    const client = await getDaemonPipelineOwnerClient();
    return client.instruction(
      'worker.pipeline.recovery.checkpoint',
      { requestId },
      {
        metadata: {
          idempotencyKey: requestId,
          deadlineAt: new Date(deadlineAt).toISOString(),
        },
      },
    );
  })();
  call.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            'The background service did not pause workflow runs in time.',
          ),
        ),
      DAEMON_PIPELINE_CHECKPOINT_BUDGET_MS,
    );
  });
  try {
    return await Promise.race([call, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export const DAEMON_PIPELINE_NOT_STARTED_HERE_MESSAGE =
  'This app did not start this workflow run.';

/** The answer to one routed request; `execution` excludes `childEnvironment`, which `respond` adds as `{}`. */
export type DaemonPipelineOwnerAnswer = {
  readonly result: WorkerPipelineHostResult;
  readonly execution?: Omit<CanopyHostExecution, 'childEnvironment'>;
};

type OwnerRequestHandler = (
  request: WorkerPipelineHostRequest,
  signal: AbortSignal,
) => Promise<DaemonPipelineOwnerAnswer>;

const NOT_STARTED_HERE: WorkerPipelineHostResult = {
  status: 'failure',
  failureReason: null,
  message: DAEMON_PIPELINE_NOT_STARTED_HERE_MESSAGE,
  outputs: {},
};

const OWNER_REQUEST_UNHANDLED: WorkerPipelineHostResult = {
  status: 'failure',
  failureReason: null,
  message: 'This workflow step cannot run in the background service.',
  outputs: {},
};

const FAILED_UNEXPECTEDLY_MESSAGE = 'The host step failed unexpectedly.';

const FAILED_UNEXPECTEDLY: WorkerPipelineHostResult = {
  status: 'failure',
  failureReason: null,
  message: FAILED_UNEXPECTEDLY_MESSAGE,
  outputs: {},
};

const RETRY_DELAY_MS = 1_000;
const RETRY_ATTEMPTS = 3;

interface InFlightApply {
  readonly abort: AbortController;
  readonly executionId: string;
  /** The daemon replayed the request meanwhile. */
  replayed?: boolean;
}

interface OwnerSubscription {
  readonly client: ElectronDaemonOwnerClient;
  stream?: CanopyClientStreamHandle<WorkerPipelineHostRequestsItem, object>;
}

const inFlight = new Map<string, InFlightApply>();
/**
 * Answers no daemon has acknowledged yet, by request id: a replayed request
 * resends its answer instead of running the host step again.
 */
const unsent = new Map<
  string,
  {
    readonly request: WorkerPipelineHostRequest;
    readonly answer: DaemonPipelineOwnerAnswer;
  }
>();
/**
 * Owner request handlers by scope (CAN-7522): `run` answers a run's `owner.*`
 * requests, and each reserved scope its own. Each is set once.
 */
const ownerHandlers = new Map<
  'run' | WorkerPipelineOwnerScope,
  OwnerRequestHandler
>();
let subscription: OwnerSubscription | null = null;
/** Counts the owner subscriptions opened; a capability bound under one ends with it (CAN-6168). */
let generation = 0;
let opening: Promise<void> | undefined;
let retries = 0;
let disposed = false;

/**
 * CAN-5095's handler for `owner.*` requests, set once by its settlement
 * module; `null` clears it. Without one, an owner request is answered
 * `{ status: 'failure', failureReason: null, message: 'This workflow step cannot run in the background service.', outputs: {} }`.
 */
/** The current owner subscription's generation (CAN-6168). */
export function daemonPipelineOwnerGeneration(): number {
  return generation;
}

function setOwnerHandler(
  scope: 'run' | WorkerPipelineOwnerScope,
  handler: OwnerRequestHandler | null,
): void {
  if (handler === null) {
    ownerHandlers.delete(scope);
    return;
  }
  const current = ownerHandlers.get(scope);
  if (current === handler) return;
  if (current)
    throw new Error(`An owner request handler is already set for ${scope}.`);
  ownerHandlers.set(scope, handler);
}

/** The run scope's handler: the same one again is kept, another throws. */
export function setDaemonPipelineOwnerRequestHandler(
  handler: OwnerRequestHandler | null,
): void {
  setOwnerHandler('run', handler);
}

/**
 * A reserved scope's handler (CAN-7522), set once like the run scope's;
 * `null` clears only that scope. Without one, the scope's requests are
 * answered as unhandled.
 */
export function setDaemonPipelineOwnerScopeHandler(
  scope: WorkerPipelineOwnerScope,
  handler: OwnerRequestHandler | null,
): void {
  setOwnerHandler(scope, handler);
}

/** The owner requests this app serves beyond the ones every owner answers. */
const SERVES = Object.entries(WORKER_PIPELINE_OWNER_SERVED_REVISIONS).map(
  ([kind, revision]) => ({ kind, revision }),
);

/**
 * The clients whose keyed definition writes this app registers (CAN-7524):
 * its definitions route and the owner session its imports ride.
 */
const WRITER_CLIENTS = [
  DESKTOP_PIPELINE_DEFINITIONS_CLIENT_INSTANCE_ID,
  DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
];

/** Opens the owner session and its host request subscription once; resolves when it is open. */
export function ensureDaemonPipelineOwnerSettlement(): Promise<void> {
  if (disposed)
    return Promise.reject(new Error('Workflow host steps are closed.'));
  if (subscription?.stream) return Promise.resolve();
  opening ??= open().finally(() => {
    opening = undefined;
  });
  return opening;
}

async function open(): Promise<void> {
  const client = await getDaemonPipelineOwnerClient();
  // A stop while the client was coming must not leave a live subscription.
  if (disposed) throw new Error('Workflow host steps are closed.');
  const opened: OwnerSubscription = { client };
  // Set before the stream opens: its first frames can precede the open result.
  subscription = opened;
  generation += 1;
  const openWith = (params: {
    serves?: typeof SERVES;
    writerClients?: typeof WRITER_CLIENTS;
  }): Promise<
    CanopyClientStreamHandle<WorkerPipelineHostRequestsItem, object>
  > =>
    client.openStream('worker.pipeline.hostRequests', params, {
      onFrame: (frame) => {
        if (subscription !== opened) return;
        if (frame.kind === 'end') closed(opened);
        else receive(opened.client, frame.item);
      },
    });
  // Each later open drops what an older daemon refuses as invalid.
  const openWithFallbacks = async (
    params: Parameters<typeof openWith>[0],
    ...older: Parameters<typeof openWith>[0][]
  ): ReturnType<typeof openWith> => {
    try {
      return await openWith(params);
    } catch (error) {
      const [next, ...oldest] = older;
      if (
        next === undefined ||
        toCanopyClientError(error).payload.kind !== 'invalid_argument' ||
        subscription !== opened
      )
        throw error;
      return openWithFallbacks(next, ...oldest);
    }
  };
  try {
    opened.stream = await openWithFallbacks(
      { serves: SERVES, writerClients: WRITER_CLIENTS },
      // A daemon from before CAN-7524's writerClients marks every keyed
      // write as this app's, as before.
      { serves: SERVES },
      // A daemon from before CAN-7522 refuses `serves` as invalid: it never
      // raises the requests this app would have said it serves.
      {},
    );
  } catch (error) {
    if (subscription === opened) subscription = null;
    throw error;
  }
  if (subscription !== opened) {
    opened.stream.close();
    return;
  }
  retries = 0;
  client.signal.addEventListener('abort', () => closed(opened), {
    once: true,
  });
  if (client.signal.aborted) {
    closed(opened);
    return;
  }
  for (const listener of openedListeners) listener();
}

const openedListeners = new Set<() => void>();
const closedListeners = new Set<() => void>();

/**
 * Called each time the owner subscription opens (including reconnects), so
 * scope handlers can resync daemon-side volatile state even when global daemon
 * health never left `'ok'` (CAN-9910). Returns the unsubscribe.
 */
export function onDaemonPipelineOwnerOpened(listener: () => void): () => void {
  openedListeners.add(listener);
  return () => openedListeners.delete(listener);
}

/**
 * Called each time the owner subscription ends or its connection drops, so
 * main can settle work a request left open (CAN-9910 B3b). Returns the
 * unsubscribe.
 */
export function onDaemonPipelineOwnerClosed(listener: () => void): () => void {
  closedListeners.add(listener);
  return () => closedListeners.delete(listener);
}

/** The stream ended or its connection dropped. */
function closed(ended: OwnerSubscription): void {
  if (subscription !== ended) return;
  subscription = null;
  ended.stream?.close();
  for (const listener of closedListeners) listener();
  retryLater();
}

/** The daemon pauses owner-bound runs 10 s after the owner goes (D17). */
function retryLater(): void {
  if (disposed || retries >= RETRY_ATTEMPTS) return;
  if (!hasOwnerBoundDaemonPipelineRuns() && ownerHandlers.size === 0) return;
  retries += 1;
  setTimeout(() => {
    if (disposed || subscription) return;
    ensureDaemonPipelineOwnerSettlement().catch(() => retryLater());
  }, RETRY_DELAY_MS).unref?.();
}

function receive(
  client: ElectronDaemonOwnerClient,
  item: WorkerPipelineHostRequestsItem,
): void {
  if (isWorkerPipelineHostWithdrawal(item)) {
    const apply = inFlight.get(item.requestId);
    if (apply?.executionId === item.executionId) apply.abort.abort();
    return;
  }
  // The daemon replays pending requests to a new subscription; a replay of
  // a request in flight joins it.
  const running = inFlight.get(item.requestId);
  if (running) {
    running.replayed = true;
    return;
  }
  const apply: InFlightApply = {
    abort: new AbortController(),
    executionId: item.executionId,
  };
  inFlight.set(item.requestId, apply);
  const held = unsent.get(item.requestId);
  const work =
    held?.request.executionId === item.executionId
      ? respond(client, held.request, held.answer)
      : settle(client, item, apply);
  void work.finally(() => {
    if (inFlight.get(item.requestId) !== apply) return;
    inFlight.delete(item.requestId);
    // A replay that came meanwhile gets the answer if it ended up held.
    const unanswered = unsent.get(item.requestId);
    if (apply.replayed && unanswered && subscription?.stream)
      receive(subscription.client, unanswered.request);
  });
}

async function settle(
  client: ElectronDaemonOwnerClient,
  request: WorkerPipelineHostRequest,
  apply: InFlightApply,
): Promise<void> {
  let answer: DaemonPipelineOwnerAnswer;
  try {
    answer = await routeDaemonPipelineHostRequest(request, apply.abort.signal);
  } catch (error) {
    logMainProcessError('Pipeline host request failed', error);
    answer = { result: FAILED_UNEXPECTEDLY };
  }
  // A call the abort ended (withdrawn, its mirror settled, or the app is
  // quitting) gets no answer: its failure would fail a run the daemon pauses
  // once its owner is gone (CAN-6033). A call that finished first still
  // answers, so its effects are not repeated on a replay.
  if (apply.abort.signal.aborted && answer.result.status === 'failure') return;
  await respond(client, request, answer);
}

function isRedactedFailure(result: WorkerPipelineHostResult): boolean {
  return (
    result.status === 'failure' &&
    result.failureReason === null &&
    result.message === FAILED_UNEXPECTEDLY_MESSAGE
  );
}

/**
 * What may be sent again for `answer` on another session or a replay. An MCP
 * authorization header goes only to the session it was issued for
 * (CAN-6168): a resend carries no header, so the step authorizes again
 * under the current owner subscription.
 */
function resendableAnswer(
  answer: DaemonPipelineOwnerAnswer,
): DaemonPipelineOwnerAnswer {
  // An admission is a live observation, not a completed host effect. A
  // reconnect can precede the daemon noticing the old stream has ended.
  if (
    answer.result.status === 'owner' &&
    answer.result.value.kind === 'bots.memory.checkAdmission'
  )
    return {
      result: {
        status: 'owner',
        value: { kind: 'bots.memory.checkAdmission', admitted: false },
      },
    };
  if (
    answer.result.status === 'owner' &&
    answer.result.value.kind === 'summary.checkAdmission'
  )
    return {
      result: {
        status: 'owner',
        value: { kind: 'summary.checkAdmission', authorized: false },
      },
    };
  if (answer.execution?.pipelineOwnerValues?.mcpAuthorization === undefined)
    return answer;
  return {
    result: {
      status: 'owner',
      value: { kind: 'mcp.authorize', grantId: null },
    },
  };
}

async function respond(
  client: ElectronDaemonOwnerClient,
  request: WorkerPipelineHostRequest,
  answer: DaemonPipelineOwnerAnswer,
): Promise<void> {
  const send = (
    target: ElectronDaemonOwnerClient,
    result: WorkerPipelineHostResult,
    execution: DaemonPipelineOwnerAnswer['execution'],
  ): Promise<unknown> =>
    target.instruction(
      'worker.pipeline.hostRequest.respond',
      {
        executionId: request.executionId,
        requestId: request.requestId,
        result,
      },
      {
        metadata: {},
        ...(execution && { execution: { childEnvironment: {}, ...execution } }),
      },
    );
  const { requestId } = request;
  try {
    await send(client, answer.result, answer.execution);
    unsent.delete(requestId);
    return;
  } catch (error) {
    let refusedBy = client;
    if (daemonUnreachableReason(error) !== null || client.signal.aborted) {
      // The session dropped: the same answer, once, on a new client.
      const resend = resendableAnswer(answer);
      let next: ElectronDaemonOwnerClient | undefined;
      try {
        next = await getDaemonPipelineOwnerClient();
        await send(next, resend.result, resend.execution);
        unsent.delete(requestId);
        return;
      } catch (resendError) {
        if (
          next === undefined ||
          daemonUnreachableReason(resendError) !== null ||
          next.signal.aborted
        ) {
          // Held for the daemon's replay of this request.
          unsent.set(requestId, { request, answer: resend });
          return;
        }
        refusedBy = next;
      }
    }
    unsent.delete(requestId);
    try {
      // The daemon refused the answer: it learns the step failed instead.
      if (!isRedactedFailure(answer.result))
        await send(refusedBy, FAILED_UNEXPECTEDLY, undefined);
    } catch {
      // The daemon answers the step itself once its deadline passes.
    }
  }
}

/**
 * One daemon host request, routed (CAN-5771). CAN-5095 PR 7 adds one branch
 * before the host-step branch: `request.request.action.startsWith('owner.')`
 * goes to `applyPipelineOwnerRequest`.
 */
/** What an owner-bound start applies its host steps with. */
export interface DaemonPipelineHostStepsTarget {
  readonly executionsDir: string;
  readonly hostSteps: {
    readonly context: Omit<PortableHostRunContext, 'executionsDir'>;
    readonly actions: PipelineHostActions;
  };
}

/** Owner-bound starts sent to the daemon whose mirror is not registered yet. */
const startingRuns = new Map<string, DaemonPipelineHostStepsTarget>();

/**
 * Registers an owner-bound start's host steps before it is sent, so a host
 * request the daemon raises before the start returns is settled, not
 * refused. The returned release runs once the mirror is registered or the
 * start fails.
 */
export function expectDaemonPipelineHostSteps(
  executionId: string,
  target: DaemonPipelineHostStepsTarget,
): () => void {
  startingRuns.set(executionId, target);
  return (): void => {
    if (startingRuns.get(executionId) === target)
      startingRuns.delete(executionId);
  };
}

function hostStepsTargetOf(
  executionId: string,
): DaemonPipelineHostStepsTarget | undefined {
  const handle = getDaemonPipelineExecutionHandle(executionId);
  const hostSteps = handle?.hostSteps;
  if (handle && hostSteps)
    return { executionsDir: handle.executionsDir, hostSteps };
  return startingRuns.get(executionId);
}

export async function routeDaemonPipelineHostRequest(
  request: WorkerPipelineHostRequest,
  signal: AbortSignal,
): Promise<DaemonPipelineOwnerAnswer> {
  // A reserved scope's request belongs to no run (CAN-7522).
  if (isWorkerPipelineOwnerScope(request.executionId)) {
    const handler = ownerHandlers.get(request.executionId);
    return handler
      ? handler(request, signal)
      : { result: OWNER_REQUEST_UNHANDLED };
  }
  if (request.request.action.startsWith('owner.')) {
    const handler = ownerHandlers.get('run');
    return handler
      ? handler(request, signal)
      : { result: OWNER_REQUEST_UNHANDLED };
  }
  const target = hostStepsTargetOf(request.executionId);
  if (
    !target ||
    portableOwner(target.hostSteps.context.executionContext) !== request.owner
  )
    return { result: NOT_STARTED_HERE };
  const { hostSteps } = target;
  const { result, values } = await applyPortableHostRequest({
    request,
    host: hostSteps.actions,
    run: { executionsDir: target.executionsDir, ...hostSteps.context },
    signal,
    onError: (error) => logMainProcessError('Pipeline host step failed', error),
  });
  return { result, execution: { pipelineHostStep: values } };
}

/** Aborts this execution's in-flight host calls and drops its held answers (the mirror settled). */
export function abortDaemonPipelineHostCalls(executionId: string): void {
  for (const apply of inFlight.values())
    if (apply.executionId === executionId) apply.abort.abort();
  for (const [requestId, held] of unsent)
    if (held.request.executionId === executionId) unsent.delete(requestId);
}

/**
 * Stops settling host requests: aborts every in-flight host call, which then
 * sends no answer, and closes the owner subscription. The daemon pauses its
 * owner-bound runs once the owner has been gone a while (CAN-6033).
 */
export function stopDaemonPipelineOwnerSettlement(): void {
  disposed = true;
  for (const apply of inFlight.values()) apply.abort.abort();
  unsent.clear();
  const current = subscription;
  subscription = null;
  current?.stream?.close();
}

export async function disposeDaemonPipelineOwnerSettlement(): Promise<void> {
  stopDaemonPipelineOwnerSettlement();
  await disposeDaemonPipelineOwner();
}
