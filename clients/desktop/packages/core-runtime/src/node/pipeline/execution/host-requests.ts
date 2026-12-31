import {
  WORKER_PIPELINE_GRANTS,
  WORKER_PIPELINE_OWNER_RESULT_KIND,
  WORKER_PIPELINE_OWNER_SCOPE_PENDING_MAX,
  isWorkerPipelineHostWithdrawal,
  isWorkerPipelineOwnerAction,
  isWorkerPipelineOwnerScope,
  workerPipelineOwnerRequestRevision,
  type CanopyCallerDescriptor,
  type CanopyInstructionHandler,
  type CanopyStreamHandlerMap,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostRequestsItem,
  type WorkerPipelineHostRespondResult,
  type WorkerPipelineHostResult,
  type WorkerPipelineHostStepValues,
  type WorkerPipelineOwnerValues,
} from '@canopy/protocol/canopy-core';

import {
  CanopyOperationError,
  canopyInvalidArgumentError,
} from '../../../runtime/errors';
import type {
  CanopyDispatcher,
  CanopyHandlerContext,
} from '../../../runtime/types';

const SETTLED_MEMORY = 1024;

export function hostRequestNotFoundError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'worker.pipeline.hostRequestNotFound',
    message: 'This host request was not raised here.',
    retry: { kind: 'never' },
  });
}

export const CHAT_TEARDOWN_SHUTDOWN = Symbol('chat teardown shutdown');

export class PipelineHostUnavailableError extends Error {
  constructor() {
    super('No core is settling host requests.');
    this.name = 'PipelineHostUnavailableError';
  }
}

export class PipelineOwnerScopeFullError extends PipelineHostUnavailableError {
  constructor() {
    super();
    this.message = 'Too many owner requests are pending in this scope.';
    this.name = 'PipelineOwnerScopeFullError';
  }
}

export interface PipelineOwnerServedKind {
  readonly kind: string;
  readonly revision: number;
}

export interface PipelineHostSubscription {
  readonly serves?: readonly PipelineOwnerServedKind[];
}

type Subscriber = (item: WorkerPipelineHostRequestsItem) => void;

function servesKind(
  subscription: PipelineHostSubscription,
  kind: string,
  revision: number,
): boolean {
  return (subscription.serves ?? []).some(
    (served) => served.kind === kind && served.revision >= revision,
  );
}

function serves(
  subscription: PipelineHostSubscription,
  request: WorkerPipelineHostRequest,
): boolean {
  const required = workerPipelineOwnerRequestRevision(request.request);
  if (required === undefined) return true;
  return servesKind(subscription, request.request.action, required);
}

export type PipelineHostStepResult = Exclude<
  WorkerPipelineHostResult,
  { status: 'owner' }
>;

export interface PipelineOwnerSettlement {
  readonly result: WorkerPipelineHostResult;
  readonly values?: WorkerPipelineOwnerValues;
  readonly checkpoint?: 'policy' | 'ai-credits' | 'gateway';
}

export interface PipelineHostStepAnswer {
  readonly result: PipelineHostStepResult;
  readonly values?: WorkerPipelineHostStepValues;
}

interface Pending {
  readonly request: WorkerPipelineHostRequest;
  resolve(
    result: WorkerPipelineHostResult,
    values?: WorkerPipelineOwnerValues,
    hostStep?: WorkerPipelineHostStepValues,
  ): void;
}

const UNEXPECTED: PipelineHostStepResult = {
  status: 'failure',
  failureReason: null,
  message: 'The host step failed unexpectedly.',
  outputs: {},
};

function isOwnerRequest(request: WorkerPipelineHostRequest): boolean {
  return isWorkerPipelineOwnerAction(request.request.action);
}

function hostStepResult(
  result: WorkerPipelineHostResult,
): PipelineHostStepResult {
  return result.status === 'owner' ? UNEXPECTED : result;
}

export function ownerSettlement(
  request: WorkerPipelineHostRequest,
  result: WorkerPipelineHostResult,
  values: WorkerPipelineOwnerValues | undefined,
): PipelineOwnerSettlement {
  if (result.status === 'failure') return { result };
  const action = request.request.action;
  if (
    result.status !== 'owner' ||
    !isWorkerPipelineOwnerAction(action) ||
    result.value.kind !== WORKER_PIPELINE_OWNER_RESULT_KIND[action]
  )
    return { result: UNEXPECTED };
  if (!values) return { result };
  const granted =
    result.value.kind === 'mcp.authorize' && result.value.grantId !== null;
  if (values.mcpAuthorization === undefined || granted)
    return { result, values };
  const kept: WorkerPipelineOwnerValues = { ...values };
  delete kept.mcpAuthorization;
  return { result, values: kept };
}

export class PipelineHostRequestBroker {
  private readonly pending = new Map<string, Pending>();
  private readonly done = new Map<
    string,
    { executionId: string; settledAt: string }
  >();
  private readonly subscribers = new Map<
    Subscriber,
    PipelineHostSubscription
  >();
  private readonly announceWithdrawals: boolean;
  private readonly capacityListeners = new Set<(scope: string) => void>();

  waitForOwnerCapacity(scope: string, signal: AbortSignal): Promise<void> {
    if (
      signal.aborted ||
      this.pendingIn(scope) < WORKER_PIPELINE_OWNER_SCOPE_PENDING_MAX
    )
      return Promise.resolve();
    return new Promise((resolve) => {
      const finish = (): void => {
        this.capacityListeners.delete(onSlot);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const onSlot = (released: string): void => {
        if (scope === released) finish();
      };
      this.capacityListeners.add(onSlot);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  constructor(options: { readonly announceWithdrawals?: boolean } = {}) {
    this.announceWithdrawals = options.announceWithdrawals === true;
  }

  servesOwner(kind: string, revision: number): boolean {
    for (const subscription of this.subscribers.values())
      if (servesKind(subscription, kind, revision)) return true;
    return false;
  }

  get settled(): boolean {
    return this.subscribers.size > 0;
  }

  raise(
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ): Promise<PipelineHostStepResult> {
    if (isOwnerRequest(request))
      return Promise.reject(
        new Error('Owner requests are raised with raiseOwner.'),
      );
    return this.enqueue(request, signal, (result) => hostStepResult(result));
  }

  raiseHostStep(
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ): Promise<PipelineHostStepAnswer> {
    if (isOwnerRequest(request))
      return Promise.reject(
        new Error('Owner requests are raised with raiseOwner.'),
      );
    return this.enqueue(request, signal, (result, _values, hostStep) => {
      const answered = hostStepResult(result);
      return hostStep && answered === result
        ? { result: answered, values: hostStep }
        : { result: answered };
    });
  }

  raiseOwner(
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ): Promise<PipelineOwnerSettlement> {
    if (!isOwnerRequest(request))
      return Promise.reject(new Error('Host steps are raised with raise.'));
    return this.enqueue(request, signal, (result, values) =>
      ownerSettlement(request, result, values),
    );
  }

  private enqueue<T>(
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
    settle: (
      result: WorkerPipelineHostResult,
      values: WorkerPipelineOwnerValues | undefined,
      hostStep: WorkerPipelineHostStepValues | undefined,
    ) => T,
  ): Promise<T> {
    const receivers = this.receiversOf(request);
    if (receivers.length === 0)
      return Promise.reject(new PipelineHostUnavailableError());
    if (
      isWorkerPipelineOwnerScope(request.executionId) &&
      this.pendingIn(request.executionId) >=
        WORKER_PIPELINE_OWNER_SCOPE_PENDING_MAX
    )
      return Promise.reject(new PipelineOwnerScopeFullError());
    return new Promise((resolve, reject) => {
      const withdrawn = (): Error => {
        const reason: unknown = signal.reason;
        return reason instanceof Error
          ? reason
          : new Error('The host request was withdrawn.');
      };
      const withdraw = (): void => {
        if (this.pending.get(request.requestId)?.request !== request) return;
        this.pending.delete(request.requestId);
        this.remember(request);
        reject(withdrawn());
        if (!this.announceWithdrawals) return;
        if (
          request.request.action === 'owner.chat.close.teardown' &&
          signal.reason === CHAT_TEARDOWN_SHUTDOWN
        )
          return;
        const withdrawal = {
          withdrawn: true,
          executionId: request.executionId,
          requestId: request.requestId,
        } as const;
        for (const subscriber of Array.from(this.subscribers.keys()))
          subscriber(withdrawal);
      };
      if (signal.aborted) {
        reject(withdrawn());
        return;
      }
      signal.addEventListener('abort', withdraw, { once: true });
      this.pending.set(request.requestId, {
        request,
        resolve: (result, values, hostStep) => {
          signal.removeEventListener('abort', withdraw);
          resolve(settle(result, values, hostStep));
        },
      });
      for (const subscriber of receivers) subscriber(request);
    });
  }

  private receiversOf(request: WorkerPipelineHostRequest): Subscriber[] {
    return Array.from(this.subscribers)
      .filter(([, subscription]) => serves(subscription, request))
      .map(([subscriber]) => subscriber);
  }

  private pendingIn(executionId: string): number {
    let count = 0;
    for (const { request } of this.pending.values())
      if (request.executionId === executionId) count += 1;
    return count;
  }

  respond(
    executionId: string,
    requestId: string,
    result: WorkerPipelineHostResult,
    values?: WorkerPipelineOwnerValues,
    hostStep?: WorkerPipelineHostStepValues,
  ): WorkerPipelineHostRespondResult {
    if (values !== undefined && values.requestId !== requestId)
      throw canopyInvalidArgumentError(
        'These owner values belong to another request.',
      );
    const pending = this.pending.get(requestId);
    if (pending?.request.executionId === executionId) {
      this.pending.delete(requestId);
      const settledAt = this.remember(pending.request);
      const owner = isOwnerRequest(pending.request);
      pending.resolve(
        result,
        owner ? values : undefined,
        owner ? undefined : hostStep,
      );
      return { executionId, requestId, outcome: 'applied', settledAt };
    }
    const done = this.done.get(requestId);
    if (done?.executionId === executionId)
      return {
        executionId,
        requestId,
        outcome: 'already_settled',
        settledAt: done.settledAt,
      };
    throw hostRequestNotFoundError();
  }

  private remember(request: WorkerPipelineHostRequest): string {
    for (const listener of this.capacityListeners)
      listener(request.executionId);
    const settledAt = new Date().toISOString();
    this.done.delete(request.requestId);
    this.done.set(request.requestId, {
      executionId: request.executionId,
      settledAt,
    });
    for (const key of Array.from(this.done.keys())) {
      if (this.done.size <= SETTLED_MEMORY) break;
      this.done.delete(key);
    }
    return settledAt;
  }

  subscribe(
    subscriber: Subscriber,
    subscription: PipelineHostSubscription = {},
  ): () => void {
    this.subscribers.set(subscriber, subscription);
    for (const { request } of Array.from(this.pending.values()))
      if (serves(subscription, request)) subscriber(request);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }
}

export interface WorkerPipelineHostRequestHandlers {
  instructions: {
    'worker.pipeline.hostRequest.respond': CanopyInstructionHandler<
      'worker.pipeline.hostRequest.respond',
      CanopyHandlerContext
    >;
  };
  streams: Pick<
    CanopyStreamHandlerMap<CanopyHandlerContext>,
    'worker.pipeline.hostRequests'
  >;
}

export function createWorkerPipelineHostRequestHandlers(
  broker: PipelineHostRequestBroker,
): WorkerPipelineHostRequestHandlers {
  return {
    instructions: {
      'worker.pipeline.hostRequest.respond': (
        { executionId, requestId, result },
        context,
      ): Promise<WorkerPipelineHostRespondResult> =>
        Promise.resolve(
          broker.respond(
            executionId,
            requestId,
            result,
            context.execution?.pipelineOwnerValues,
            context.execution?.pipelineHostStep,
          ),
        ),
    },
    streams: {
      'worker.pipeline.hostRequests': (
        params,
        _context,
        sink,
      ): Promise<() => void> => {
        let stop: (() => void) | null = null;
        stop = broker.subscribe(
          (item) => {
            if (sink.emit(item) === null) stop?.();
          },
          params.serves ? { serves: params.serves } : {},
        );
        return Promise.resolve(() => stop?.());
      },
    },
  };
}

export function pipelineHostCoreCaller(
  authorityId: string,
): CanopyCallerDescriptor {
  return {
    principalId: 'core',
    clientInstanceId: 'core-pipeline-host-requests',
    authorityId,
    interfaceKind: 'desktop',
    grants: [WORKER_PIPELINE_GRANTS.host],
  };
}

export async function settlePipelineHostRequests(options: {
  dispatcher: Pick<CanopyDispatcher, 'openStream' | 'instruction'>;
  caller: CanopyCallerDescriptor;
  apply(
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ): Promise<WorkerPipelineHostResult | PipelineOwnerSettlement>;
  onError?(error: unknown, request: WorkerPipelineHostRequest): void;
}): Promise<() => void> {
  const controller = new AbortController();
  const handle = await options.dispatcher.openStream(
    'worker.pipeline.hostRequests',
    {},
    {
      caller: options.caller,
      signal: controller.signal,
      onFrame: (frame) => {
        if (frame.kind !== 'item') return;
        const item = frame.item;
        if (!isHostRequestsItem(item) || isWorkerPipelineHostWithdrawal(item))
          return;
        const request = item;
        void (async (): Promise<void> => {
          let settlement: PipelineOwnerSettlement;
          try {
            const applied = await options.apply(request, controller.signal);
            settlement = 'status' in applied ? { result: applied } : applied;
          } catch (error) {
            options.onError?.(error, request);
            settlement = { result: UNEXPECTED };
          }
          const respond = (
            settled: PipelineOwnerSettlement,
          ): Promise<unknown> =>
            options.dispatcher.instruction(
              'worker.pipeline.hostRequest.respond',
              {
                executionId: request.executionId,
                requestId: request.requestId,
                result: settled.result,
              },
              {
                caller: options.caller,
                metadata: {},
                ...(settled.values
                  ? {
                      execution: {
                        childEnvironment: {},
                        pipelineOwnerValues: settled.values,
                      },
                    }
                  : {}),
              },
            );
          await respond(settlement).catch((error: unknown) => {
            if (settlement.result === UNEXPECTED) return undefined;
            options.onError?.(error, request);
            return respond({ result: UNEXPECTED }).catch(() => undefined);
          });
        })();
      },
    },
  );
  return () => {
    controller.abort();
    handle.close();
  };
}

function isHostRequestsItem(
  value: unknown,
): value is WorkerPipelineHostRequestsItem {
  return typeof value === 'object' && value !== null && 'requestId' in value;
}
