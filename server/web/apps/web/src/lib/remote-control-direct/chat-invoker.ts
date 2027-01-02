import {
  CoreCoworkRequestError,
  type CoreCoworkInvoker,
  type CoreCoworkStream,
} from '@canopy/app-state/core-cowork';
import {
  CanopyErrorKindSchema,
  CanopyOperationCodeSchema,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  REMOTE_CORE_DEFAULT_DEADLINE_MS,
  REMOTE_TRANSPORT_DISCONNECTED_CODE,
  type CoreCallError,
} from '@canopy/protocol/remote-control';
import type { DirectControlClient } from './client';
import type { DirectCoreStreamEvent } from './protocol';

export const PAIRED_CHAT_NOT_CONNECTED =
  "Couldn't load this chat. The computer isn't connected.";

export const PAIRED_CHAT_UPDATES_UNSUPPORTED =
  "Chat updates aren't available for this computer.";
const CHAT_OPERATION_VERSION = 1;
const LOST_CONNECTION_CODES: ReadonlySet<unknown> = new Set([
  REMOTE_TRANSPORT_DISCONNECTED_CODE,
  'not_connected',
]);

type PairedCore = Pick<
  ReturnType<DirectControlClient['core']>,
  'call' | 'subscribe'
>;
type StreamStep = Awaited<ReturnType<CoreCoworkStream['next']>>;
type StreamEnd =
  | { readonly kind: 'done' }
  | { readonly kind: 'failed'; readonly error: CoreCoworkRequestError };

export interface PairedChatInvoker extends CoreCoworkInvoker {
  endStream(): void;
}

export function createPairedChatInvoker(
  core: PairedCore,
  onUpdating: (updating: boolean) => void = () => undefined,
): PairedChatInvoker {
  let end: () => void = () => undefined;
  return {
    async request(method, params) {
      try {
        const reply = await core.call(method, CHAT_OPERATION_VERSION, params, {
          deadlineMs: REMOTE_CORE_DEFAULT_DEADLINE_MS,
        });
        return reply.ok
          ? { ok: true, value: reply.result }
          : { ok: false, error: toPayload(reply.error) };
      } catch (error) {
        if (!isLostConnection(error)) throw error;
        return {
          ok: false,
          error: {
            kind: 'unavailable',
            message: PAIRED_CHAT_NOT_CONNECTED,
            retry: { kind: 'same_request' },
          },
        };
      }
    },
    openStream: (method, params) =>
      openPairedStream(core, method, params, onUpdating, (close) => {
        end = close;
      }),
    endStream: () => end(),
  };
}

function openPairedStream(
  core: PairedCore,
  method: string,
  params: Record<string, unknown>,
  onUpdating: (updating: boolean) => void,
  onAsked: (close: () => void) => void,
): Promise<CoreCoworkStream> {
  return new Promise((resolve, reject) => {
    const frames: unknown[] = [];
    let end: StreamEnd | null = null;
    let opened = false;
    let interrupted = false;
    let waiting: {
      resolve(step: StreamStep): void;
      reject(error: Error): void;
    } | null = null;
    let release: (() => void) | null = null;

    const finish = (next: StreamEnd): void => {
      if (end !== null) return;
      end = next;
      release?.();
      release = null;
      if (!opened && next.kind === 'failed') reject(next.error);
      else open();
      const reader = waiting;
      waiting = null;
      if (next.kind === 'failed') reader?.reject(next.error);
      else reader?.resolve({ done: true });
    };

    const stream: CoreCoworkStream = {
      next() {
        if (frames.length > 0)
          return Promise.resolve({ done: false, value: frames.shift() });
        if (end?.kind === 'failed') return Promise.reject(end.error);
        if (end !== null) return Promise.resolve({ done: true });
        return new Promise((resolveNext, rejectNext) => {
          waiting = { resolve: resolveNext, reject: rejectNext };
        });
      },
      close() {
        finish({ kind: 'done' });
        return Promise.resolve();
      },
    };

    const open = (): void => {
      opened = true;
      resolve(stream);
    };

    const receive = (event: DirectCoreStreamEvent): void => {
      if (end !== null) return;
      if (event.kind === 'ended') finish({ kind: 'done' });
      else if (event.kind === 'paused') {
        if (event.reason === 'disconnected') interrupted = true;
        else if (event.error?.kind === 'resource_exhausted') {
          interrupted = true;
          onUpdating(false);
        } else if (event.reason === 'stream_ended') finish({ kind: 'done' });
        else
          finish({
            kind: 'failed',
            error:
              event.error === undefined
                ? new CoreCoworkRequestError({
                    kind: 'capability_unavailable',
                    message: PAIRED_CHAT_UPDATES_UNSUPPORTED,
                    retry: { kind: 'never' },
                  })
                : new CoreCoworkRequestError(toPayload(event.error)),
          });
      } else if (interrupted) finish({ kind: 'done' });
      else if (event.kind === 'open') {
        onUpdating(true);
        open();
      } else if (waiting === null) frames.push(event.frame);
      else {
        const reader = waiting;
        waiting = null;
        reader.resolve({ done: false, value: event.frame });
      }
    };

    onAsked(() => finish({ kind: 'done' }));
    const unsubscribe = core.subscribe(
      method,
      CHAT_OPERATION_VERSION,
      params,
      receive,
    );
    if (end === null) release = unsubscribe;
    else unsubscribe();
  });
}

function toPayload(error: CoreCallError): CanopyErrorPayload {
  const kind = CanopyErrorKindSchema.safeParse(error.kind);
  const code = CanopyOperationCodeSchema.safeParse(error.code);
  return {
    kind: kind.success ? kind.data : 'internal',
    message: error.message,
    ...(code.success ? { code: code.data } : {}),
    retry: error.retry ?? { kind: 'never' },
  };
}

function isLostConnection(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    LOST_CONNECTION_CODES.has(error.code)
  );
}
