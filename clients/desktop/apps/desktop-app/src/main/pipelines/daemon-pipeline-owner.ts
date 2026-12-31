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
  getDaemonOwnerSession,
  getDaemonPipelineOwnerClient,
  isDaemonOwnerUnavailable,
  type ElectronDaemonOwnerClient,
} from '../canopy-runtime/electron-daemon-owner';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import {
  DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
  DESKTOP_PIPELINE_DEFINITIONS_CLIENT_INSTANCE_ID,
} from '../canopy-runtime/daemon-owner-identity';
import { ChatCloseReplay } from '../lib/chat-close-replay';
import { logMainProcessError } from '../lib/main-process-logging';
import {
  getDaemonPipelineExecutionHandle,
  hasOwnerBoundDaemonPipelineRuns,
} from './daemon-pipeline-execution';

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

export type DaemonPipelineAdvisorRunOutcome =
  | { readonly served: true; readonly data: WorkerPipelineAdvisorRunResult }
  | { readonly served: false };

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

export const DAEMON_PIPELINE_CHECKPOINT_BUDGET_MS = 10_000;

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
const PAIRED_RESEND_REFUSAL =
  'The paired session no longer authorizes this change.';

const FAILED_UNEXPECTEDLY: WorkerPipelineHostResult = {
  status: 'failure',
  failureReason: null,
  message: FAILED_UNEXPECTEDLY_MESSAGE,
  outputs: {},
};

const RETRY_DELAY_MS = 1_000;
const RETRY_ATTEMPTS = 3;
const REPLAY_WAIT_MS = 250;

interface InFlightApply {
  readonly abort: AbortController;
  readonly close?: ChatCloseReplay;
  readonly teardown: boolean;
  readonly prepare: boolean;
  readonly executionId: string;
  readonly daemon: string | undefined;
  replayed?: boolean;
}

interface OwnerSubscription {
  readonly client: ElectronDaemonOwnerClient;
  stream?: CanopyClientStreamHandle<WorkerPipelineHostRequestsItem, object>;
}

const inFlight = new Map<string, InFlightApply>();
const unsent = new Map<
  string,
  {
    readonly request: WorkerPipelineHostRequest;
    readonly answer: DaemonPipelineOwnerAnswer;
    readonly closeAbort?: AbortController;
  }
>();
const ownerHandlers = new Map<
  'run' | WorkerPipelineOwnerScope,
  OwnerRequestHandler
>();
let subscription: OwnerSubscription | null = null;
let generation = 0;
let opening: Promise<void> | undefined;
let retries = 0;
let disposed = false;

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

export function setDaemonPipelineOwnerRequestHandler(
  handler: OwnerRequestHandler | null,
): void {
  setOwnerHandler('run', handler);
}

export function setDaemonPipelineOwnerScopeHandler(
  scope: WorkerPipelineOwnerScope,
  handler: OwnerRequestHandler | null,
): void {
  setOwnerHandler(scope, handler);
}

export async function answerDaemonPipelineRunEnd(
  { request, deadlineAt }: WorkerPipelineHostRequest,
  signal: AbortSignal,
): Promise<DaemonPipelineOwnerAnswer> {
  if (request.action !== 'owner.pipeline.run.end')
    return { result: OWNER_REQUEST_UNHANDLED };
  if (signal.aborted || Date.parse(deadlineAt) <= Date.now())
    return { result: FAILED_UNEXPECTEDLY };
  const { endPipelineRunForDaemon } = await import('./pipeline-worker-host');
  return {
    result: {
      status: 'owner',
      value: {
        kind: 'pipeline.run.end',
        outcome: await endPipelineRunForDaemon(request.executionId),
      },
    },
  };
}

const SERVES = Object.entries(WORKER_PIPELINE_OWNER_SERVED_REVISIONS).map(
  ([kind, revision]) => ({ kind, revision }),
);

const WRITER_CLIENTS = [
  DESKTOP_PIPELINE_DEFINITIONS_CLIENT_INSTANCE_ID,
  DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
];

export function ensureDaemonPipelineOwnerSettlement(): Promise<void> {
  return openSettlement(false);
}

export function retryDaemonPipelineOwnerSettlement(): Promise<void> {
  return openSettlement(true);
}

function openSettlement(reprobe: boolean): Promise<void> {
  if (disposed)
    return Promise.reject(new Error('Workflow host steps are closed.'));
  if (subscription?.stream) return Promise.resolve();
  opening ??= open(reprobe).finally(() => {
    opening = undefined;
  });
  return opening;
}

async function serveDefinitionRequests(): Promise<void> {
  const { registerDaemonDefinitionOwnerRequests } =
    await import('./daemon-definition-owner-requests');
  registerDaemonDefinitionOwnerRequests();
}

async function open(reprobe: boolean): Promise<void> {
  await serveDefinitionRequests();
  setDaemonPipelineOwnerScopeHandler(
    'core:pipeline-cancel',
    answerDaemonPipelineRunEnd,
  );
  const client = reprobe
    ? (await getDaemonOwnerSession({ reprobe: true })).client
    : await getDaemonPipelineOwnerClient();
  if (disposed) throw new Error('Workflow host steps are closed.');
  const opened: OwnerSubscription = { client };
  subscription = opened;
  generation += 1;
  const openWith = (params: {
    serves?: typeof SERVES;
    writerClients?: typeof WRITER_CLIENTS;
    processId?: number;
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
      {
        serves: SERVES,
        writerClients: WRITER_CLIENTS,
        processId: process.pid,
      },
      { serves: SERVES, writerClients: WRITER_CLIENTS },
      { serves: SERVES },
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
  orphanUnreplayed(opened);
  for (const listener of openedListeners) listener();
}

function daemonProcessOf(client: {
  readonly identity?: {
    readonly runtimeId: string;
    readonly daemonEpoch: string;
  };
}): string | undefined {
  const { identity } = client;
  return identity && `${identity.runtimeId}\0${identity.daemonEpoch}`;
}

function orphanUnreplayed(opened: OwnerSubscription): void {
  const daemon = daemonProcessOf(opened.client);
  const unreplayed = (): InFlightApply[] =>
    [...inFlight.values()].filter(
      ({ teardown, close }) => teardown && close?.paused !== undefined,
    );
  for (const { daemon: raisedBy, close } of unreplayed())
    if (daemon && raisedBy && raisedBy !== daemon) close?.orphaned();
  if (unreplayed().length === 0) return;
  setTimeout(() => {
    if (subscription !== opened) return;
    for (const { close } of unreplayed()) close?.orphaned();
  }, REPLAY_WAIT_MS).unref?.();
}

const openedListeners = new Set<() => void>();
const closedListeners = new Set<() => void>();

export function onDaemonPipelineOwnerOpened(listener: () => void): () => void {
  openedListeners.add(listener);
  return () => openedListeners.delete(listener);
}

export function onDaemonPipelineOwnerClosed(listener: () => void): () => void {
  closedListeners.add(listener);
  return () => closedListeners.delete(listener);
}

function closed(ended: OwnerSubscription): void {
  if (subscription !== ended) return;
  subscription = null;
  ended.stream?.close();
  for (const apply of inFlight.values()) {
    if (apply.prepare) apply.abort.abort();
    if (apply.teardown) apply.close?.pause();
  }
  for (const listener of closedListeners) listener();
  retryLater();
}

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
    const held = unsent.get(item.requestId);
    if (held?.request.executionId === item.executionId)
      held.closeAbort?.abort();
    return;
  }
  const close = item.executionId === 'core:chat-close';
  if (close && Date.parse(item.deadlineAt) <= Date.now()) return;
  const running = inFlight.get(item.requestId);
  if (running) {
    if (running.executionId !== item.executionId) return;
    if (item.request.action === 'owner.chat.close.teardown')
      running.close?.replayed();
    running.replayed = true;
    return;
  }
  const abort = new AbortController();
  const apply: InFlightApply = {
    abort,
    executionId: item.executionId,
    daemon: daemonProcessOf(client),
    prepare: item.request.action === 'owner.chat.close.prepare',
    teardown: item.request.action === 'owner.chat.close.teardown',
    ...(close && { close: new ChatCloseReplay(abort, item.deadlineAt) }),
  };
  inFlight.set(item.requestId, apply);
  const held = unsent.get(item.requestId);
  if (apply.close) {
    held?.closeAbort?.abort();
    abort.signal.addEventListener(
      'abort',
      () => {
        apply.close?.dispose();
        if (inFlight.get(item.requestId) === apply)
          inFlight.delete(item.requestId);
        if (unsent.get(item.requestId)?.closeAbort === abort)
          unsent.delete(item.requestId);
      },
      { once: true },
    );
  }
  const work =
    held?.request.executionId === item.executionId
      ? respond(
          client,
          held.request,
          held.answer,
          apply.close ? abort : undefined,
        )
      : settle(client, item, apply);
  void work.finally(() => {
    if (unsent.get(item.requestId)?.closeAbort !== abort)
      apply.close?.dispose();
    if (inFlight.get(item.requestId) !== apply) return;
    inFlight.delete(item.requestId);
    const unanswered = unsent.get(item.requestId);
    if (apply.replayed && unanswered && subscription?.stream)
      receive(subscription.client, unanswered.request);
  });
}

function isAllowedModelPrepare(answer: DaemonPipelineOwnerAnswer): boolean {
  return (
    answer.result.status === 'owner' &&
    answer.result.value.kind === 'chat.modelChange.prepare' &&
    answer.result.value.allowed
  );
}

const pairedAtAnswer = new WeakMap<DaemonPipelineOwnerAnswer, boolean>();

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
  if (
    apply.abort.signal.aborted &&
    (apply.close || answer.result.status === 'failure')
  )
    return;
  if (apply.close?.isOrphan) return;
  if (isAllowedModelPrepare(answer))
    pairedAtAnswer.set(answer, await preparesPairedChange(request));
  await respond(client, request, answer, apply.close ? apply.abort : undefined);
}

function isRedactedFailure(result: WorkerPipelineHostResult): boolean {
  return (
    result.status === 'failure' &&
    result.failureReason === null &&
    result.message === FAILED_UNEXPECTEDLY_MESSAGE
  );
}

async function preparesPairedChange(
  request: WorkerPipelineHostRequest,
): Promise<boolean> {
  const owner = request.request;
  if (
    owner.action !== 'owner.chat.modelChange.prepare' ||
    owner.publishGuardId === undefined
  )
    return false;
  try {
    const { chatModelChangePublishGuardIsPaired } =
      await import('../canopy-runtime/chat-model-change-owner-responder');
    return chatModelChangePublishGuardIsPaired(owner.publishGuardId);
  } catch {
    return true;
  }
}

function resendableAnswer(
  answer: DaemonPipelineOwnerAnswer,
): DaemonPipelineOwnerAnswer {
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
  if (
    answer.result.status === 'owner' &&
    answer.result.value.kind === 'chat.pairedCreate.check' &&
    answer.result.value.allowed
  )
    return {
      result: {
        status: 'owner',
        value: { kind: 'chat.pairedCreate.check', allowed: false },
      },
    };
  if (
    answer.result.status === 'owner' &&
    answer.result.value.kind === 'chat.modelChange.prepare' &&
    answer.result.value.allowed &&
    (pairedAtAnswer.get(answer) ?? true)
  )
    return {
      result: {
        status: 'owner',
        value: {
          ...answer.result.value,
          allowed: false,
          reason: PAIRED_RESEND_REFUSAL,
        },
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
  closeAbort?: AbortController,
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
    if (closeAbort?.signal.aborted) return;
    unsent.delete(requestId);
    return;
  } catch (error) {
    if (closeAbort?.signal.aborted) return;
    let refusedBy = client;
    if (daemonUnreachableReason(error) !== null || client.signal.aborted) {
      const resend = resendableAnswer(answer);
      let next: ElectronDaemonOwnerClient | undefined;
      try {
        next = await getDaemonPipelineOwnerClient();
        if (closeAbort?.signal.aborted) return;
        await send(next, resend.result, resend.execution);
        if (closeAbort?.signal.aborted) return;
        unsent.delete(requestId);
        return;
      } catch (resendError) {
        if (closeAbort?.signal.aborted) return;
        if (
          next === undefined ||
          daemonUnreachableReason(resendError) !== null ||
          next.signal.aborted
        ) {
          unsent.set(requestId, { request, answer: resend, closeAbort });
          return;
        }
        refusedBy = next;
      }
    }
    unsent.delete(requestId);
    try {
      if (!isRedactedFailure(answer.result))
        await send(refusedBy, FAILED_UNEXPECTEDLY, undefined);
    } catch {}
  }
}

export interface DaemonPipelineHostStepsTarget {
  readonly executionsDir: string;
  readonly hostSteps: {
    readonly context: Omit<PortableHostRunContext, 'executionsDir'>;
    readonly actions: PipelineHostActions;
  };
}

const startingRuns = new Map<string, DaemonPipelineHostStepsTarget>();

type HostStepsContext = DaemonPipelineHostStepsTarget['hostSteps']['context'];

const childRuns = new Map<
  string,
  { readonly rootId: string; readonly context: HostStepsContext }
>();

export function admitDaemonPipelineChildHostSteps(
  rootId: string,
  childExecutionId: string,
  context: HostStepsContext,
): () => void {
  const child = { rootId, context };
  childRuns.set(childExecutionId, child);
  return (): void => {
    if (childRuns.get(childExecutionId) === child)
      childRuns.delete(childExecutionId);
  };
}

export function daemonPipelineHostStepsContext(
  executionId: string,
): HostStepsContext | undefined {
  return hostStepsTargetOf(executionId)?.hostSteps.context;
}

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
  const child = childRuns.get(executionId);
  if (child) {
    const root = hostStepsTargetOf(child.rootId);
    return (
      root && {
        ...root,
        hostSteps: { ...root.hostSteps, context: child.context },
      }
    );
  }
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

export function abortDaemonPipelineHostCalls(executionId: string): void {
  const ends = (id: string): boolean =>
    id === executionId || childRuns.get(id)?.rootId === executionId;
  for (const apply of inFlight.values())
    if (ends(apply.executionId)) apply.abort.abort();
  for (const [requestId, held] of unsent)
    if (ends(held.request.executionId)) {
      held.closeAbort?.abort();
      unsent.delete(requestId);
    }
}

export function stopDaemonPipelineOwnerSettlement(): void {
  disposed = true;
  for (const apply of inFlight.values()) apply.abort.abort();
  for (const held of unsent.values()) held.closeAbort?.abort();
  unsent.clear();
  const current = subscription;
  subscription = null;
  current?.stream?.close();
}

export async function disposeDaemonPipelineOwnerSettlement(): Promise<void> {
  stopDaemonPipelineOwnerSettlement();
  await disposeDaemonPipelineOwner();
}
