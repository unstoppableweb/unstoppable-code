import {
  CANOPY_HOST_EXECUTION_MEMBER,
  CanopyCallerDescriptorSchema,
  CanopyJsonRpcMessageSchema,
  CanopyJsonRpcRequestSchema,
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  decodeCanopyError,
  type CanopyCallerDescriptor,
  type CanopyHostExecution,
  type CanopyJsonRpcMessage,
  type CanopyJsonRpcNotification,
  type CanopyJsonRpcRequest,
  type CanopyOperationEnvelopes,
  type CanopyRequestMetadata,
} from '@canopy/protocol/canopy-core';
import { createCanopyDispatcher } from './dispatcher';
import type {
  CanopyHandlerContext,
  CanopyStreamSink,
  InProcessCanopyClient,
} from './types';
import {
  parseWorkerExecutorReceipt,
  type WorkerExecutorReceipt,
} from './worker-executor-receipts';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyCapabilityUnavailableError,
  canopyDeadlineExceededError,
  canopyInvalidArgumentError,
  canopyInvalidHandlerResultError,
  canopyUnavailableError,
} from './errors';
import {
  bindOperations,
  CANCEL_METHOD,
  capacityError,
  directed,
  isTransportRefusal,
  MAX_PENDING,
  MAX_STREAMS,
  RECEIPT_METHOD,
  RELEASE_METHOD,
  subscriptionOf,
  transportStopError,
  type BoundOperation,
  type CallKind,
  type WorkerBindingConnection,
  type WorkerBindingDefinitions,
} from './local-worker-binding-wire';

type ForwardedContext = Pick<
  CanopyHandlerContext,
  'metadata' | 'signal' | 'execution' | 'workerSettlement' | 'holdWorkerReply'
>;
type ForwardedCall = (
  params: unknown,
  context: ForwardedContext,
) => Promise<unknown>;
type ForwardedStream = (
  params: unknown,
  context: ForwardedContext,
  sink: CanopyStreamSink<unknown>,
) => Promise<() => void>;

export interface InProcessWorkerBindingForwarders {
  readonly queries: Readonly<Record<string, ForwardedCall>>;
  readonly instructions: Readonly<Record<string, ForwardedCall>>;
  readonly streams: Readonly<Record<string, ForwardedStream>>;
}

export interface LocalWorkerBindingClient extends InProcessCanopyClient {
  readonly forwarders: InProcessWorkerBindingForwarders;
  readonly signal: AbortSignal;
  receipt(
    operation: string,
    idempotencyKey: string,
  ): Promise<WorkerExecutorReceipt | null>;
  releaseReceipt(operation: string, idempotencyKey: string): void;
  close(error?: CanopyOperationError): void;
}

export interface ConnectLocalWorkerBindingOptions {
  readonly definitions: WorkerBindingDefinitions;
  readonly boundOperations?: () => ReturnType<typeof bindOperations>;
  readonly caller: CanopyCallerDescriptor;
  readonly connection: WorkerBindingConnection;
  readonly workerExited?: Promise<unknown>;
  readonly queriesSettled?: () => Promise<void>;
}

type EnvelopeSchema = CanopyOperationEnvelopes['request'];
interface PendingCall {
  reply(message: CanopyJsonRpcMessage): void;
  fail(error: CanopyOperationError, unsent?: true): void;
}
interface StreamRoute {
  readonly name: string;
  readonly requestId: string;
  readonly notification: EnvelopeSchema;
  sink: CanopyStreamSink<unknown> | null;
  release(): void;
}
interface CallOptions {
  metadata?: CanopyRequestMetadata;
  signal?: AbortSignal;
  execution?: CanopyHostExecution;
  workerSettlement?: (settled: Promise<void>) => void;
  holdWorkerReply?: boolean;
}

type WorkerReply = 'result' | 'error' | 'stopped' | 'unsent';

function withoutDeadline(
  metadata: CanopyRequestMetadata,
): CanopyRequestMetadata {
  const copy = { ...metadata };
  delete copy.deadlineAt;
  return copy;
}

const EndOutcomeSchema = CanopyStreamEndSchema.pick({
  outcome: true,
  error: true,
});

export function connectLocalWorkerBinding({
  definitions,
  boundOperations,
  caller: callerInput,
  connection,
  workerExited,
  queriesSettled,
}: ConnectLocalWorkerBindingOptions): LocalWorkerBindingClient {
  const caller = CanopyCallerDescriptorSchema.parse(callerInput);
  Object.freeze(caller.grants);
  Object.freeze(caller);
  const operations = boundOperations?.() ?? bindOperations(definitions);
  const pending = new Map<string, PendingCall>();
  const routes = new Map<string, StreamRoute>();
  const stopped = new AbortController();
  let sequence = 0;
  let closed = false;
  let openingStreams = 0;
  let requestSends = 0;
  const stop = (error: CanopyOperationError): void => {
    if (closed) return;
    closed = true;
    connection.signal.removeEventListener('abort', disconnected);
    pending.forEach((call) => call.fail(error));
    pending.clear();
    const open = Array.from(routes.values());
    routes.clear();
    for (const route of open) {
      const { sink } = route;
      route.sink = null;
      route.release();
      sink?.end('error', error.payload);
    }
    stopped.abort(error);
    connection.close(error.payload);
  };
  const disconnected = (): void => stop(canopyUnavailableError());
  const transportFailure = (error: unknown): void =>
    stop(transportStopError(error));

  const sendCancel = (requestId: string): void => {
    if (closed) return;
    void connection
      .send({ jsonrpc: '2.0', method: CANCEL_METHOD, params: { requestId } })
      .catch(transportFailure);
  };
  const transmit = (request: CanopyJsonRpcRequest): void => {
    requestSends += 1;
    void connection
      .send(request)
      .catch((error: unknown) => {
        if (connection.signal.aborted) return transportFailure(error);
        const id = String(request.id);
        const call = pending.get(id);
        pending.delete(id);
        if (isTransportRefusal(error))
          call?.fail(transportStopError(error), true);
        else call?.fail(transportStopError(error));
      })
      .finally(() => {
        requestSends -= 1;
      });
  };
  const admit = (
    kind: CallKind,
    name: string,
    params: unknown,
    { metadata, signal, execution, holdWorkerReply }: CallOptions,
  ): {
    id: string;
    request: CanopyJsonRpcRequest;
    operation: BoundOperation;
    deadlineAt: number | undefined;
  } => {
    const operation = operations[kind].get(name);
    if (closed)
      throw operation
        ? directed(operation.definition, canopyUnavailableError())
        : canopyUnavailableError();
    if (!operation) throw canopyCapabilityUnavailableError();
    const id = `worker-request-${++sequence}`;
    let request: CanopyJsonRpcRequest;
    try {
      const parsed = operation.definition.params.parse(params);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      )
        throw new Error('Operation params must be an object');
      request = CanopyJsonRpcRequestSchema.parse({
        jsonrpc: '2.0',
        id,
        method: name,
        params: {
          ...parsed,
          ...(metadata === undefined
            ? {}
            : {
                _meta: holdWorkerReply ? withoutDeadline(metadata) : metadata,
              }),
          ...(execution === undefined
            ? {}
            : { [CANOPY_HOST_EXECUTION_MEMBER]: execution }),
        },
      });
      operation.envelopes.request.parse(request);
    } catch {
      throw canopyInvalidArgumentError('Invalid worker transport request.');
    }
    if (signal?.aborted) throw canopyCancelledError();
    const deadline = holdWorkerReply
      ? metadata?.deadlineAt
      : request.params._meta?.deadlineAt;
    const deadlineAt =
      deadline === undefined ? undefined : Date.parse(deadline);
    if (deadlineAt !== undefined && deadlineAt <= Date.now())
      throw directed(operation.definition, canopyDeadlineExceededError());
    if (pending.size >= MAX_PENDING || requestSends >= MAX_PENDING)
      throw capacityError('Worker request capacity exceeded.');
    return { id, request, operation, deadlineAt };
  };
  const workerSettled = async (
    kind: 'query' | 'instruction',
    name: string,
    { metadata, holdWorkerReply }: CallOptions,
    workerReplied: Promise<WorkerReply>,
  ): Promise<void> => {
    const reply = await workerReplied;
    if (reply === 'unsent') return;
    const key =
      metadata && 'idempotencyKey' in metadata
        ? metadata.idempotencyKey
        : undefined;
    if (reply === 'result') return;
    if (key === undefined) {
      if (reply === 'stopped' && kind === 'query')
        await (workerExited ?? queriesSettled?.());
      if (reply === 'stopped' && holdWorkerReply)
        await (workerExited ?? new Promise<never>(() => undefined));
      return;
    }
    for (let delayMs = 25; ; delayMs = Math.min(delayMs * 2, 1_000)) {
      const answered = await receipt(name, key).then(
        () => true,
        () => false,
      );
      if (answered) return;
      if (closed) {
        await (workerExited ?? new Promise<never>(() => undefined));
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  };
  const call = async (
    kind: 'query' | 'instruction',
    name: string,
    params: unknown,
    options: CallOptions,
  ): Promise<unknown> => {
    const { id, request, operation, deadlineAt } = admit(
      kind,
      name,
      params,
      options,
    );
    const { signal } = options;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): boolean => {
        if (settled) return false;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        return true;
      };
      const fail = (error: CanopyOperationError): void => {
        if (!finish()) return;
        reject(directed(operation.definition, error));
        if (!options.holdWorkerReply) sendCancel(id);
      };
      const cancel = (): void => fail(canopyCancelledError());
      let replied: (reply: WorkerReply) => void = () => undefined;
      const workerReplied = new Promise<WorkerReply>((resolveReplied) => {
        replied = resolveReplied;
      });
      pending.set(id, {
        fail: (error, unsent): void => {
          replied(unsent ? 'unsent' : 'stopped');
          fail(error);
        },
        reply: (message): void => {
          replied('result' in message ? 'result' : 'error');
          if (!finish()) return;
          try {
            const parsed = CanopyJsonRpcMessageSchema.parse(
              operation.envelopes.response.parse(message),
            );
            if ('error' in parsed)
              reject(new CanopyOperationError(decodeCanopyError(parsed.error)));
            else if ('result' in parsed) resolve(parsed.result);
            else reject(canopyInvalidHandlerResultError());
          } catch {
            reject(canopyInvalidHandlerResultError());
          }
        },
      });
      transmit(request);
      if (options.workerSettlement)
        options.workerSettlement(
          workerSettled(kind, name, options, workerReplied),
        );
      signal?.addEventListener('abort', cancel, { once: true });
      if (deadlineAt !== undefined) {
        const schedule = (): void => {
          const remaining = deadlineAt - Date.now();
          if (remaining <= 0) fail(canopyDeadlineExceededError());
          else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
        };
        schedule();
      }
      if (signal?.aborted) cancel();
    });
  };
  const receipt = (
    operation: string,
    idempotencyKey: string,
  ): Promise<WorkerExecutorReceipt | null> => {
    if (closed) return Promise.reject(canopyUnavailableError());
    if (pending.size >= MAX_PENDING || requestSends >= MAX_PENDING)
      return Promise.reject(capacityError('Worker request capacity exceeded.'));
    const id = `worker-request-${++sequence}`;
    return new Promise((resolve, reject) => {
      pending.set(id, {
        fail: reject,
        reply: (message): void => {
          if ('error' in message) {
            reject(new CanopyOperationError(decodeCanopyError(message.error)));
            return;
          }
          const result = 'result' in message ? message.result : undefined;
          const value =
            typeof result === 'object' && result !== null && 'receipt' in result
              ? result.receipt
              : undefined;
          const parsed =
            value === null ? null : parseWorkerExecutorReceipt(value);
          if (parsed === undefined) reject(canopyInvalidHandlerResultError());
          else resolve(parsed);
        },
      });
      transmit({
        jsonrpc: '2.0',
        id,
        method: RECEIPT_METHOD,
        params: { operation, idempotencyKey },
      });
    });
  };
  const releaseReceipt = (operation: string, idempotencyKey: string): void => {
    if (closed) return;
    void connection
      .send({
        jsonrpc: '2.0',
        method: RELEASE_METHOD,
        params: { operation, idempotencyKey },
      })
      .catch(transportFailure);
  };
  const detach = (route: StreamRoute): void => {
    if (route.sink === null) return;
    route.sink = null;
    route.release();
    sendCancel(route.requestId);
  };
  const openRemoteStream = (
    name: string,
    params: unknown,
    options: CallOptions,
    sink: CanopyStreamSink<unknown>,
  ): Promise<() => void> => {
    const { id, request, operation } = admit('stream', name, params, options);
    const { notification } = operation.envelopes;
    if (notification === undefined) throw canopyCapabilityUnavailableError();
    if (routes.size + openingStreams >= MAX_STREAMS)
      throw capacityError('Worker stream capacity exceeded.');
    const { signal } = options;
    openingStreams += 1;
    return new Promise((resolve, reject) => {
      let opening = true;
      const onAbort = (): void => {
        if (!opening) return detach(route);
        opening = false;
        reject(canopyCancelledError());
        sendCancel(id);
      };
      const route: StreamRoute = {
        name,
        requestId: id,
        notification,
        sink,
        release: () => signal?.removeEventListener('abort', onAbort),
      };
      pending.set(id, {
        fail: (error): void => {
          openingStreams -= 1;
          route.release();
          if (opening) reject(error);
          opening = false;
        },
        reply: (message): void => {
          openingStreams -= 1;
          const wasOpening = opening;
          opening = false;
          const valid = operation.envelopes.response.safeParse(message).success;
          if (!('result' in message)) {
            route.release();
            if (wasOpening)
              reject(
                valid && 'error' in message
                  ? new CanopyOperationError(decodeCanopyError(message.error))
                  : canopyInvalidHandlerResultError(),
              );
            return;
          }
          const subscriptionId = subscriptionOf(message.result);
          if (subscriptionId === undefined || routes.has(subscriptionId)) {
            route.release();
            if (wasOpening) reject(canopyInvalidHandlerResultError());
            throw canopyInvalidHandlerResultError();
          }
          routes.set(subscriptionId, route);
          if (!wasOpening) {
            route.sink = null;
            route.release();
          } else if (!valid) {
            reject(canopyInvalidHandlerResultError());
            detach(route);
          } else resolve(() => detach(route));
        },
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      transmit(request);
    });
  };
  const deliver = (message: CanopyJsonRpcNotification): void => {
    const { params } = message;
    const subscriptionId =
      typeof params.subscriptionId === 'string' ? params.subscriptionId : '';
    const route = routes.get(subscriptionId);
    const end = route !== undefined && message.method === `${route.name}.end`;
    if (!route || (!end && message.method !== `${route.name}.item`))
      throw canopyInvalidHandlerResultError();
    const valid = route.notification.safeParse(message).success;
    if (end) {
      routes.delete(subscriptionId);
      const { sink } = route;
      route.sink = null;
      route.release();
      const parsed = EndOutcomeSchema.safeParse({
        outcome: params.outcome,
        error: params.error,
      });
      const cursor = CanopyStreamCursorSchema.safeParse(params.cursor);
      if (valid && parsed.success && cursor.success)
        sink?.endAt(
          cursor.data,
          parsed.data.outcome,
          parsed.data.error ?? undefined,
        );
      else sink?.end('error', canopyInvalidHandlerResultError().payload);
      return;
    }
    if (route.sink === null) return;
    const cursor = CanopyStreamCursorSchema.safeParse(params.cursor);
    if (!valid || !cursor.success) {
      route.sink.end('error', canopyInvalidHandlerResultError().payload);
      return detach(route);
    }
    if (route.sink.emitAt(cursor.data, params.item) === null) detach(route);
  };
  const read = async (): Promise<void> => {
    while (!closed) {
      const message = CanopyJsonRpcMessageSchema.parse(
        await connection.receive(),
      );
      if ('method' in message) {
        if ('id' in message) throw canopyInvalidHandlerResultError();
        deliver(message);
        continue;
      }
      if (typeof message.id !== 'string')
        throw canopyInvalidHandlerResultError();
      const pendingCall = pending.get(message.id);
      if (!pendingCall) throw canopyInvalidHandlerResultError();
      pending.delete(message.id);
      pendingCall.reply(message);
    }
  };
  connection.signal.addEventListener('abort', disconnected, { once: true });
  if (connection.signal.aborted) disconnected();
  else void read().catch(transportFailure);

  const queries: Record<string, ForwardedCall> = {};
  const instructions: Record<string, ForwardedCall> = {};
  const streams: Record<string, ForwardedStream> = {};
  for (const name of Object.keys(definitions.queries))
    queries[name] = (
      params,
      { metadata, signal, execution, workerSettlement },
    ): Promise<unknown> =>
      call('query', name, params, {
        metadata,
        signal,
        execution,
        workerSettlement,
      });
  for (const name of Object.keys(definitions.instructions))
    instructions[name] = (
      params,
      { metadata, signal, execution, workerSettlement, holdWorkerReply },
    ): Promise<unknown> =>
      call('instruction', name, params, {
        metadata,
        signal,
        execution,
        workerSettlement,
        ...(holdWorkerReply && { holdWorkerReply }),
      });
  for (const name of Object.keys(definitions.streams))
    streams[name] = async (
      params,
      { metadata, signal, execution },
      sink,
    ): Promise<() => void> =>
      openRemoteStream(name, params, { metadata, signal, execution }, sink);
  const local = createCanopyDispatcher({
    profile: 'worker',
    definitions: {
      queries: {},
      instructions: {},
      streams: definitions.streams,
    },
    handlers: { queries: {}, instructions: {}, streams },
  });
  return {
    forwarders: { queries, instructions, streams },
    signal: stopped.signal,
    query: (name, params, options = {}): Promise<unknown> =>
      call('query', name, params, options),
    instruction: (name, params, options = {}): Promise<unknown> =>
      call('instruction', name, params, options),
    openStream: (name, params, options = {}) =>
      local.openStream(name, params, { ...options, caller }),
    receipt,
    releaseReceipt,
    close: (error = canopyUnavailableError()): void => stop(error),
  };
}
