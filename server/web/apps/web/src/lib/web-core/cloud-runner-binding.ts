import 'server-only';
import {
  CANOPY_HOST_EXECUTION_MEMBER,
  CanopyErrorPayloadSchema,
  CanopyJsonRpcMessageSchema,
  CanopyJsonRpcRequestSchema,
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_QUERY_DEFINITIONS,
  WORKER_PIPELINE_RUNNER_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_STREAM_DEFINITIONS,
  composeCanopyOperationEnvelopes,
  decodeCanopyError,
  type CanopyErrorPayload,
  type CanopyInstructionDefinition,
  type CanopyJsonRpcMessage,
  type CanopyOperationEnvelopes,
  type CanopyQueryDefinition,
  type CanopyRetryDirective,
  type CanopyStreamCursor,
  type CanopyStreamDefinition,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_SESSION_LEASE_METHOD,
  PipelineSessionLeaseSchema,
  type PipelineSessionLease,
} from '@canopy/protocol/pipeline-relay';

export const CLOUD_RUNNER_OPERATIONS = {
  queries: {
    'worker.pipeline.execution.get':
      WORKER_PIPELINE_QUERY_DEFINITIONS['worker.pipeline.execution.get'],
    'worker.pipeline.execution.list':
      WORKER_PIPELINE_QUERY_DEFINITIONS['worker.pipeline.execution.list'],
  },
  instructions: {
    'worker.pipeline.execution.start':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.start'
      ],
    'worker.pipeline.execution.cancel':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.cancel'
      ],
    'worker.pipeline.hostRequest.respond':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.hostRequest.respond'
      ],
    'worker.pipeline.execution.resume':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.resume'
      ],
    'worker.pipeline.execution.retry':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.retry'
      ],
    'worker.pipeline.matrixJob.retry':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.matrixJob.retry'
      ],
    'worker.pipeline.matrixVariant.cancel':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.matrixVariant.cancel'
      ],
    ...WORKER_PIPELINE_RUNNER_INSTRUCTION_DEFINITIONS,
  },
  streams: {
    'worker.pipeline.execution.events':
      WORKER_PIPELINE_STREAM_DEFINITIONS['worker.pipeline.execution.events'],
    'worker.pipeline.hostRequests':
      WORKER_PIPELINE_STREAM_DEFINITIONS['worker.pipeline.hostRequests'],
  },
} as const;

export type CloudRunnerQuery = keyof typeof CLOUD_RUNNER_OPERATIONS.queries;
export type CloudRunnerInstruction =
  keyof typeof CLOUD_RUNNER_OPERATIONS.instructions;
export type CloudRunnerStream = keyof typeof CLOUD_RUNNER_OPERATIONS.streams;

const CANCEL_METHOD = 'worker.binding.cancel';

const MAX_PENDING = 128;
const MAX_STREAMS = 128;

export class CloudRunnerCallError extends Error {
  readonly name = 'CloudRunnerCallError';
  constructor(readonly payload: CanopyErrorPayload) {
    super(payload.message);
  }
}

type Definition =
  | CanopyQueryDefinition
  | CanopyInstructionDefinition
  | CanopyStreamDefinition;

interface Bound {
  readonly definition: Definition;
  readonly envelopes: CanopyOperationEnvelopes;
}

function bind(): Map<string, Bound> {
  const bound = new Map<string, Bound>();
  for (const map of [
    CLOUD_RUNNER_OPERATIONS.queries,
    CLOUD_RUNNER_OPERATIONS.instructions,
    CLOUD_RUNNER_OPERATIONS.streams,
  ])
    for (const [name, definition] of Object.entries(map))
      bound.set(name, {
        definition,
        envelopes: composeCanopyOperationEnvelopes(name, definition),
      });
  return bound;
}

const OPERATIONS = bind();

function unavailable(
  definition: Definition | undefined,
  message = 'The cloud runner is not reachable.',
): CanopyErrorPayload {
  const retry: CanopyRetryDirective =
    definition?.kind === 'instruction' && definition.idempotency === 'keyed'
      ? { kind: 'same_idempotency_key' }
      : definition?.kind === 'instruction' &&
          definition.idempotency !== 'inherent'
        ? { kind: 'never' }
        : { kind: 'same_request' };
  return { kind: 'unavailable', message, retry };
}

function cancelled(): CanopyErrorPayload {
  return {
    kind: 'cancelled',
    message: 'The cloud runner call was cancelled.',
    retry: { kind: 'never' },
  };
}

function invalidResult(): CanopyErrorPayload {
  return {
    kind: 'internal',
    message: 'The cloud runner sent an invalid frame.',
    retry: { kind: 'never' },
  };
}

export interface CloudRunnerLink {
  send(text: string): boolean;
  onFailed?(error: CanopyErrorPayload): void;
}

export interface CloudRunnerStreamHandlers {
  onItem(item: unknown, cursor: CanopyStreamCursor): void;
  onEnd(end: {
    readonly outcome: string;
    readonly error: CanopyErrorPayload | null;
    readonly cursor: CanopyStreamCursor | null;
  }): void;
}

export interface CloudRunnerStreamHandle {
  readonly acceptedCursor: CanopyStreamCursor | null;
  close(): void;
}

interface PendingCall {
  readonly bound: Bound | undefined;
  reply(message: CanopyJsonRpcMessage): void;
  fail(error: CanopyErrorPayload): void;
}

interface StreamRoute {
  readonly name: string;
  readonly requestId: string;
  readonly bound: Bound;
  handlers: CloudRunnerStreamHandlers | null;
}

const EndSchema = CanopyStreamEndSchema.pick({ outcome: true, error: true });

export class CloudRunnerBinding {
  private readonly pending = new Map<string, PendingCall>();
  private readonly routes = new Map<string, StreamRoute>();
  private sequence = 0;
  private closedWith: CanopyErrorPayload | null = null;

  constructor(private readonly link: CloudRunnerLink) {}

  get closed(): boolean {
    return this.closedWith !== null;
  }

  query(
    name: CloudRunnerQuery,
    params: object,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.call(name, params, undefined, signal);
  }

  instruction(
    name: CloudRunnerInstruction,
    params: object,
    idempotencyKey?: string,
  ): Promise<unknown> {
    return this.call(name, params, idempotencyKey);
  }

  openStream(
    name: CloudRunnerStream,
    params: object,
    handlers: CloudRunnerStreamHandlers,
    signal?: AbortSignal,
  ): Promise<CloudRunnerStreamHandle> {
    const bound = OPERATIONS.get(name);
    if (!bound)
      return Promise.reject(new CloudRunnerCallError(invalidResult()));
    if (this.routes.size >= MAX_STREAMS)
      return Promise.reject(
        new CloudRunnerCallError({
          kind: 'resource_exhausted',
          message: 'Too many cloud runner streams are open.',
          retry: { kind: 'never' },
        }),
      );
    let route: StreamRoute | null = null;
    let acceptedCursor: CanopyStreamCursor | null = null;
    const open = (id: string, result: unknown): boolean => {
      const parsed = CanopyStreamCursorSchema.nullable().safeParse(
        typeof result === 'object' &&
          result !== null &&
          'acceptedCursor' in result
          ? result.acceptedCursor
          : null,
      );
      const subscriptionId =
        typeof result === 'object' &&
        result !== null &&
        'subscriptionId' in result &&
        typeof result.subscriptionId === 'string'
          ? result.subscriptionId
          : null;
      if (
        subscriptionId === null ||
        !parsed.success ||
        this.routes.has(subscriptionId)
      )
        return false;
      route = {
        name,
        requestId: id,
        bound,
        handlers: signal?.aborted === true ? null : handlers,
      };
      acceptedCursor = parsed.data;
      this.routes.set(subscriptionId, route);
      return true;
    };
    return this.request(name, bound, params, undefined, open, signal).then(
      () => {
        const opened = route;
        if (opened === null) throw new CloudRunnerCallError(invalidResult());
        return {
          acceptedCursor,
          close: () => {
            if (opened.handlers === null) return;
            opened.handlers = null;
            this.sendCancel(opened.requestId);
          },
        };
      },
    );
  }

  receive(text: string): void {
    if (this.closedWith !== null) return;
    let message: CanopyJsonRpcMessage;
    try {
      message = CanopyJsonRpcMessageSchema.parse(JSON.parse(text));
    } catch {
      this.fail(invalidResult());
      return;
    }
    if ('method' in message) {
      if ('id' in message || !this.deliver(message.method, message.params))
        this.fail(invalidResult());
      return;
    }
    if (typeof message.id !== 'string') {
      this.fail(invalidResult());
      return;
    }
    const call = this.pending.get(message.id);
    if (!call) {
      this.fail(invalidResult());
      return;
    }
    this.pending.delete(message.id);
    call.reply(message);
  }

  private fail(error: CanopyErrorPayload): void {
    if (this.closedWith !== null) return;
    this.close(error);
    this.link.onFailed?.(error);
  }

  close(error?: CanopyErrorPayload): void {
    if (this.closedWith !== null) return;
    const reason = error ?? unavailable(undefined);
    this.closedWith = reason;
    const calls = [...this.pending.values()];
    this.pending.clear();
    for (const call of calls)
      call.fail(
        reason.kind === 'unavailable'
          ? unavailable(call.bound?.definition, reason.message)
          : reason,
      );
    const routes = [...this.routes.values()];
    this.routes.clear();
    for (const route of routes) {
      const { handlers } = route;
      route.handlers = null;
      handlers?.onEnd({
        outcome: 'error',
        error:
          reason.kind === 'unavailable'
            ? unavailable(route.bound.definition, reason.message)
            : reason,
        cursor: null,
      });
    }
  }

  private call(
    name: CloudRunnerQuery | CloudRunnerInstruction,
    params: object,
    idempotencyKey: string | undefined,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const bound = OPERATIONS.get(name);
    if (!bound)
      return Promise.reject(new CloudRunnerCallError(invalidResult()));
    return this.request(
      name,
      bound,
      params,
      idempotencyKey,
      undefined,
      signal,
    ).then(({ result }) => result);
  }

  private request(
    name: string,
    bound: Bound,
    params: object,
    idempotencyKey: string | undefined,
    onResult?: (id: string, result: unknown) => boolean,
    signal?: AbortSignal,
  ): Promise<{ id: string; result: unknown }> {
    if (signal?.aborted === true)
      return Promise.reject(new CloudRunnerCallError(cancelled()));
    if (this.closedWith !== null)
      return Promise.reject(
        new CloudRunnerCallError(unavailable(bound.definition)),
      );
    if (this.pending.size >= MAX_PENDING)
      return Promise.reject(
        new CloudRunnerCallError({
          kind: 'resource_exhausted',
          message: 'Too many cloud runner calls are open.',
          retry: { kind: 'never' },
        }),
      );
    const id = `web-core-request-${String((this.sequence += 1))}`;
    if (CANOPY_HOST_EXECUTION_MEMBER in params)
      return Promise.reject(
        new CloudRunnerCallError({
          kind: 'invalid_argument',
          message:
            'A cloud runner request never carries host execution values.',
          retry: { kind: 'never' },
        }),
      );
    let request: CanopyJsonRpcMessage;
    try {
      const body = bound.definition.params.parse(params);
      if (typeof body !== 'object' || body === null || Array.isArray(body))
        throw new Error('Operation params must be an object.');
      request = CanopyJsonRpcRequestSchema.parse({
        jsonrpc: '2.0',
        id,
        method: name,
        params: {
          ...body,
          ...(idempotencyKey === undefined
            ? {}
            : { _meta: { idempotencyKey } }),
        },
      });
      bound.envelopes.request.parse(request);
    } catch {
      return Promise.reject(
        new CloudRunnerCallError({
          kind: 'invalid_argument',
          message: 'Invalid cloud runner request.',
          retry: { kind: 'never' },
        }),
      );
    }
    return new Promise((resolveCall, rejectCall) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        rejectCall(new CloudRunnerCallError(cancelled()));
        this.sendCancel(id);
      };
      const done = (): boolean => {
        signal?.removeEventListener('abort', onAbort);
        if (settled) return false;
        settled = true;
        return true;
      };
      const resolve = (value: { id: string; result: unknown }): void => {
        if (done()) resolveCall(value);
      };
      const reject = (error: CloudRunnerCallError): void => {
        if (done()) rejectCall(error);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        bound,
        fail: (error) => reject(new CloudRunnerCallError(error)),
        reply: (message) => {
          const parsed = bound.envelopes.response.safeParse(message);
          if (!parsed.success || !('id' in message)) {
            reject(new CloudRunnerCallError(invalidResult()));
            this.fail(invalidResult());
            return;
          }
          if ('error' in message) {
            const payload = CanopyErrorPayloadSchema.safeParse(
              decodeCanopyError(message.error),
            );
            reject(
              new CloudRunnerCallError(
                payload.success ? payload.data : invalidResult(),
              ),
            );
          } else if ('result' in message) {
            if (onResult && !onResult(id, message.result)) {
              reject(new CloudRunnerCallError(invalidResult()));
              this.fail(invalidResult());
              return;
            }
            resolve({ id, result: message.result });
          } else reject(new CloudRunnerCallError(invalidResult()));
        },
      });
      if (!this.link.send(JSON.stringify(request))) {
        this.pending.delete(id);
        reject(new CloudRunnerCallError(unavailable(bound.definition)));
      }
    });
  }

  private deliver(method: string, params: Record<string, unknown>): boolean {
    const subscriptionId =
      typeof params.subscriptionId === 'string' ? params.subscriptionId : '';
    const route = this.routes.get(subscriptionId);
    if (!route) return false;
    const end = method === `${route.name}.end`;
    if (!end && method !== `${route.name}.item`) return false;
    const notification = route.bound.envelopes.notification;
    if (
      notification === undefined ||
      !notification.safeParse({ jsonrpc: '2.0', method, params }).success
    )
      return false;
    const cursor = CanopyStreamCursorSchema.safeParse(params.cursor);
    if (end) {
      this.routes.delete(subscriptionId);
      const { handlers } = route;
      route.handlers = null;
      const parsed = EndSchema.safeParse({
        outcome: params.outcome,
        error: params.error,
      });
      if (!parsed.success) return false;
      handlers?.onEnd({
        outcome: parsed.data.outcome,
        error: parsed.data.error ?? null,
        cursor: cursor.success ? cursor.data : null,
      });
      return true;
    }
    if (!cursor.success) return false;
    route.handlers?.onItem(params.item, cursor.data);
    return true;
  }

  reportLease(lease: PipelineSessionLease): boolean {
    if (this.closedWith !== null) return false;
    const notice = PipelineSessionLeaseSchema.parse({
      jsonrpc: '2.0',
      method: PIPELINE_SESSION_LEASE_METHOD,
      params: lease,
    });
    return this.link.send(JSON.stringify(notice));
  }

  private sendCancel(requestId: string): void {
    if (this.closedWith !== null) return;
    this.link.send(
      JSON.stringify({
        jsonrpc: '2.0',
        method: CANCEL_METHOD,
        params: { requestId },
      }),
    );
  }
}
