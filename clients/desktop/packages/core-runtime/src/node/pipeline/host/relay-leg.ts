import {
  CANOPY_HOST_EXECUTION_MEMBER,
  CanopyJsonRpcMessageSchema,
  type CanopyCallerDescriptor,
  type CanopyJsonRpcMessage,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_SESSION_LEASE_METHOD,
  PIPELINE_SESSION_MAX_PLAINTEXT_BYTES,
  PipelineSessionLeaseSchema,
  type PipelineSessionLease,
} from '@canopy/protocol/pipeline-relay';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  canopyUnavailableError,
} from '../../../runtime/errors';
import { serveLocalWorkerBinding } from '../../../runtime/local-worker-binding-server';
import {
  errorResponse,
  type WorkerBindingConnection,
  type WorkerBindingDefinitions,
} from '../../../runtime/local-worker-binding-wire';
import type { CanopyDispatcher } from '../../../runtime/types';
import {
  createPipelineRelaySession,
  type PipelineRelaySessionFailure,
} from './relay-session';

export interface PipelineRelayLegOptions {
  readonly dispatcher: CanopyDispatcher;
  readonly definitions: WorkerBindingDefinitions;
  readonly caller: CanopyCallerDescriptor;
  readonly sessionKey: Uint8Array;
  readonly send: (text: string) => boolean;
  readonly onEnded?: (reason: PipelineRelayLegEnd) => void;
  readonly nonce?: () => Buffer;
  readonly onLease?: (lease: PipelineSessionLease) => 'refuse' | void;
  readonly trace?: (direction: 'in' | 'out', envelope: string) => void;
}

export type PipelineRelayLegEnd =
  | { readonly kind: 'session'; readonly reason: PipelineRelaySessionFailure }
  | { readonly kind: 'binding' };

export interface PipelineRelayLeg {
  receive(text: string): void;
  close(): void;
  readonly signal: AbortSignal;
  readonly established: boolean;
}

function carriesHostExecution(message: CanopyJsonRpcMessage): boolean {
  return (
    'method' in message &&
    Object.prototype.hasOwnProperty.call(
      message.params,
      CANOPY_HOST_EXECUTION_MEMBER,
    )
  );
}

function isLeaseNotice(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'method' in value &&
    value.method === PIPELINE_SESSION_LEASE_METHOD
  );
}

function hostExecutionRefused(): CanopyOperationError {
  return canopyInvalidArgumentError(
    'A relay request never carries host execution values.',
  );
}

export function servePipelineRelayLeg(
  options: PipelineRelayLegOptions,
): PipelineRelayLeg {
  const ended = new AbortController();
  const inbound: CanopyJsonRpcMessage[] = [];
  let waiting:
    | {
        resolve(message: CanopyJsonRpcMessage): void;
        reject(error: Error): void;
      }
    | undefined;

  const end = (reason: PipelineRelayLegEnd | null): void => {
    if (ended.signal.aborted) return;
    ended.abort();
    session.close();
    waiting?.reject(canopyUnavailableError());
    waiting = undefined;
    if (reason !== null) options.onEnded?.(reason);
  };

  const deliver = (message: CanopyJsonRpcMessage): void => {
    const receiver = waiting;
    waiting = undefined;
    if (receiver) receiver.resolve(message);
    else inbound.push(message);
  };

  const sendEnvelope = (message: CanopyJsonRpcMessage): void => {
    const text = JSON.stringify(message);
    if (Buffer.byteLength(text, 'utf8') > PIPELINE_SESSION_MAX_PLAINTEXT_BYTES)
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        message: 'The reply is larger than the relay carries.',
        retry: { kind: 'never' },
      });
    options.trace?.('out', text);
    if (!session.send(text)) {
      end({ kind: 'binding' });
      throw canopyUnavailableError();
    }
  };

  const session = createPipelineRelaySession({
    role: 'runner',
    sessionKey: options.sessionKey,
    send: options.send,
    onReady: () => undefined,
    onMessage: (plaintext) => {
      options.trace?.('in', plaintext);
      let value: unknown;
      try {
        value = JSON.parse(plaintext);
      } catch {
        end({ kind: 'binding' });
        return;
      }
      if (isLeaseNotice(value)) {
        const notice = PipelineSessionLeaseSchema.safeParse(value);
        if (!notice.success) end({ kind: 'binding' });
        else if (options.onLease?.(notice.data.params) === 'refuse')
          end({ kind: 'binding' });
        return;
      }
      const parsed = CanopyJsonRpcMessageSchema.safeParse(value);
      if (!parsed.success) {
        end({ kind: 'binding' });
        return;
      }
      const message = parsed.data;
      if (!carriesHostExecution(message)) {
        deliver(message);
        return;
      }
      if ('id' in message && message.id !== null)
        try {
          sendEnvelope(errorResponse(message.id, hostExecutionRefused()));
        } catch {}
    },
    onFailed: (reason) => end({ kind: 'session', reason }),
    ...(options.nonce && { nonce: options.nonce }),
  });

  const connection: WorkerBindingConnection = {
    signal: ended.signal,
    send: (message) =>
      Promise.resolve().then(() => {
        if (ended.signal.aborted) throw canopyUnavailableError();
        sendEnvelope(message);
      }),
    receive: () => {
      if (ended.signal.aborted) return Promise.reject(canopyUnavailableError());
      const next = inbound.shift();
      if (next) return Promise.resolve(next);
      return new Promise((resolve, reject) => {
        waiting = { resolve, reject };
      });
    },
    close: () => end({ kind: 'binding' }),
  };

  const server = serveLocalWorkerBinding({
    dispatcher: options.dispatcher,
    definitions: options.definitions,
    caller: options.caller,
    connection,
  });
  server.signal.addEventListener('abort', () => end({ kind: 'binding' }), {
    once: true,
  });

  return {
    receive: (text) => {
      if (!ended.signal.aborted) session.receive(text);
    },
    close: () => {
      if (ended.signal.aborted) return;
      end(null);
      server.close();
    },
    signal: ended.signal,
    get established() {
      return session.ready;
    },
  };
}
