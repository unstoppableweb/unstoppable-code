import { CanopyClientError, toCanopyClientError } from '@canopy/core-client';
import { canopyDaemonRefusal } from '@canopy/core-client/node';
import {
  W5AuthorityUnreachableError,
  type W5AuthorityUnreachableReason,
} from '@canopy/core-runtime/node/w5/file-store';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import type {
  W5RecordPortCall,
  W5RecordPortClient,
  W5RecordPortRunner,
} from '../lib/w5-daemon-record-store';
import { isW5DaemonFlipCompiled } from '../lib/w5-flip-gate';
import { daemonUnreachableReason } from './electron-daemon-connection';

export interface W5RecordPortGuardOptions {
  readonly connect: () => Promise<W5RecordPortClient>;
  readonly owner: AbortSignal;
  readonly held?: () => boolean;
  readonly onUnreachable?: (tag: BackgroundServiceUnreachableReason) => void;
}

export function w5UnreachableReasonForTag(
  tag: BackgroundServiceUnreachableReason,
): W5AuthorityUnreachableReason {
  return tag === 'connection_lost' || tag === 'reconnect_failed'
    ? 'lost'
    : 'connect';
}

function typedCode(error: unknown): string | undefined {
  return error instanceof CanopyClientError ? error.payload.code : undefined;
}

function isLiveOverload(error: unknown): boolean {
  if (!(error instanceof CanopyClientError)) return false;
  const { kind, details } = error.payload;
  const cause: unknown =
    typeof details === 'object' && details !== null && !Array.isArray(details)
      ? Object.getOwnPropertyDescriptor(details, 'w5HostUnavailable')?.value
      : undefined;
  return (
    (kind === 'resource_exhausted' &&
      (cause === 'queue-full' || cause === 'queued-wait')) ||
    (kind === 'unavailable' && cause === 'queued-wait')
  );
}

function isHandoffRefusal(error: unknown): boolean {
  if (canopyDaemonRefusal(error) !== null) return true;
  const { details } = toCanopyClientError(error).payload;
  return (
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    typeof Object.getOwnPropertyDescriptor(details, 'w5Handoff')?.value ===
      'string'
  );
}

function connectFailure(
  error: unknown,
  options: W5RecordPortGuardOptions,
): unknown {
  if (options.owner.aborted || error instanceof W5AuthorityUnreachableError)
    return error;
  const tag = daemonUnreachableReason(error);
  if (tag === null) return error;
  try {
    options.onUnreachable?.(tag);
  } catch {}
  if (isW5DaemonFlipCompiled() && isHandoffRefusal(error)) return error;
  return new W5AuthorityUnreachableError(
    'refused',
    w5UnreachableReasonForTag(tag),
    error,
  );
}

function sentCallFailure(
  call: W5RecordPortCall<unknown>,
  error: unknown,
  signal: AbortSignal,
  owner: AbortSignal,
): unknown {
  if (
    owner.aborted ||
    !signal.aborted ||
    error instanceof W5AuthorityUnreachableError ||
    typedCode(error) !== undefined ||
    isLiveOverload(error)
  )
    return error;
  return new W5AuthorityUnreachableError(
    call.kind === 'instruction' ? 'outcome-unknown' : 'refused',
    'lost',
    error,
  );
}

export function guardW5RecordPortCalls(
  options: W5RecordPortGuardOptions,
): W5RecordPortRunner {
  const { owner } = options;
  return async <T>(call: W5RecordPortCall<T>): Promise<T> => {
    if (!owner.aborted && options.held?.())
      throw new W5AuthorityUnreachableError('refused', 'held');
    let client: W5RecordPortClient;
    try {
      client = await options.connect();
    } catch (error) {
      throw connectFailure(error, options);
    }
    if (!client.manifest.has('operations', call.operation))
      throw new W5AuthorityUnreachableError('refused', 'w5_host_unavailable');
    const { signal } = client;
    if (signal.aborted && !owner.aborted)
      throw new W5AuthorityUnreachableError('refused', 'lost');
    try {
      return await call.run(client);
    } catch (error) {
      throw sentCallFailure(call, error, signal, owner);
    }
  };
}
