import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { CoreFeedbackHandlers } from '@canopy/core-runtime/feedback';
import {
  FEEDBACK_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyRequestMetadata,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import type { ElectronDaemonClient } from './electron-daemon-host';

/**
 * `core.feedback.*` routed to core-daemon on macOS, Linux and Windows
 * (CAN-9905 / CAN-4171). Core-daemon owns the Cloud account calls, the
 * `turn_feedback_outbox` file and automatic outbox flushes; Electron main
 * fails closed with no local fallback and never writes the outbox file.
 */
export const DAEMON_FEEDBACK_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const DEFAULT_DEADLINE_MS = 30_000;

export type FeedbackDaemonClient = Pick<
  ElectronDaemonClient,
  'query' | 'instruction' | 'manifest'
>;

export interface DaemonFeedbackRouteDeps {
  readonly platform?: PlatformOperatingSystem | null;
  readonly session?: (signal?: AbortSignal) => Promise<FeedbackDaemonClient>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonFeedback(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return platform !== null && DAEMON_FEEDBACK_PLATFORMS[platform] === true;
}

async function defaultFeedbackSession(
  signal: AbortSignal,
): Promise<FeedbackDaemonClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:feedback',
    authorityId,
    interfaceKind: 'desktop',
    grants: [FEEDBACK_GRANTS.read, FEEDBACK_GRANTS.write],
  };
  const { client } = await getElectronDaemonConnections().get(caller, signal);
  return client;
}

function forwardCallOptions(context: CanopyHandlerContext): {
  readonly metadata: CanopyRequestMetadata;
  readonly signal: AbortSignal;
} {
  const incoming = context.metadata;
  const metadata: CanopyRequestMetadata = {
    ...(incoming.idempotencyKey === undefined
      ? {}
      : { idempotencyKey: incoming.idempotencyKey }),
    ...(incoming.traceparent === undefined
      ? {}
      : { traceparent: incoming.traceparent }),
    ...(incoming.tracestate === undefined
      ? {}
      : { tracestate: incoming.tracestate }),
    deadlineAt:
      incoming.deadlineAt ??
      new Date(Date.now() + DEFAULT_DEADLINE_MS).toISOString(),
  };
  return { metadata, signal: context.signal };
}

type FeedbackIdempotency = 'inherent' | 'keyed';

function unavailableDaemon(
  idempotency: FeedbackIdempotency,
  sent: boolean,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: 'The background service is unavailable for feedback.',
      retry: sent
        ? { kind: 'never' }
        : idempotency === 'keyed'
          ? { kind: 'same_idempotency_key' }
          : { kind: 'same_request' },
    },
    cause,
  );
}

function unservedOperation(operation: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: `The background service does not serve ${operation}.`,
    retry: { kind: 'never' },
  });
}

function normalizeRouteError(
  error: unknown,
  idempotency: FeedbackIdempotency,
  sent: boolean,
): never {
  const payload =
    error instanceof CanopyOperationError || error instanceof CanopyClientError
      ? error.payload
      : null;
  if (payload !== null) {
    const { kind, message, retry, details, referenceId } = payload;
    const validRetry =
      idempotency === 'keyed'
        ? retry.kind === 'same_request'
          ? ({ kind: 'never' } as const)
          : retry
        : retry.kind === 'same_idempotency_key'
          ? ({ kind: 'never' } as const)
          : retry;
    throw new CanopyOperationError(
      {
        kind,
        message,
        retry: validRetry,
        ...(details === undefined ? {} : { details }),
        ...(referenceId === undefined ? {} : { referenceId }),
      },
      error,
    );
  }
  throw unavailableDaemon(idempotency, sent, error);
}

async function openClient(
  deps: DaemonFeedbackRouteDeps,
  operation: string,
  idempotency: FeedbackIdempotency,
  signal: AbortSignal,
): Promise<FeedbackDaemonClient> {
  const platform = deps.platform !== undefined ? deps.platform : hostPlatform();
  if (!selectDaemonFeedback(platform)) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Feedback is not routed to the background service on this host.',
      retry: { kind: 'never' },
    });
  }
  const session = deps.session ?? defaultFeedbackSession;
  let client: FeedbackDaemonClient;
  try {
    client = await session(signal);
  } catch (error) {
    normalizeRouteError(error, idempotency, false);
  }
  if (!client.manifest.has('operations', operation)) {
    throw unservedOperation(operation);
  }
  return client;
}

/**
 * Desktop dispatcher handlers for `core.feedback.*` that forward every call
 * to core-daemon over the proven desktop peer session, failing closed with no
 * in-process fallback.
 */
export function createDaemonFeedbackRouteHandlers(
  deps: DaemonFeedbackRouteDeps = {},
): Pick<CoreFeedbackHandlers, 'queries' | 'instructions'> {
  return {
    queries: {
      'core.feedback.turn.list': async (params, context) => {
        const client = await openClient(
          deps,
          'core.feedback.turn.list',
          'inherent',
          context.signal,
        );
        try {
          return await client.query(
            'core.feedback.turn.list',
            params,
            forwardCallOptions(context),
          );
        } catch (error) {
          normalizeRouteError(error, 'inherent', true);
        }
      },
    },
    instructions: {
      'core.feedback.turn.rate': async (params, context) => {
        const client = await openClient(
          deps,
          'core.feedback.turn.rate',
          'inherent',
          context.signal,
        );
        try {
          return await client.instruction(
            'core.feedback.turn.rate',
            params,
            forwardCallOptions(context),
          );
        } catch (error) {
          normalizeRouteError(error, 'inherent', true);
        }
      },
      'core.feedback.turn.update': async (params, context) => {
        const client = await openClient(
          deps,
          'core.feedback.turn.update',
          'inherent',
          context.signal,
        );
        try {
          return await client.instruction(
            'core.feedback.turn.update',
            params,
            forwardCallOptions(context),
          );
        } catch (error) {
          normalizeRouteError(error, 'inherent', true);
        }
      },
      'core.feedback.turn.delete': async (params, context) => {
        const client = await openClient(
          deps,
          'core.feedback.turn.delete',
          'inherent',
          context.signal,
        );
        try {
          return await client.instruction(
            'core.feedback.turn.delete',
            params,
            forwardCallOptions(context),
          );
        } catch (error) {
          normalizeRouteError(error, 'inherent', true);
        }
      },
      'core.feedback.submit': async (params, context) => {
        const client = await openClient(
          deps,
          'core.feedback.submit',
          'keyed',
          context.signal,
        );
        try {
          return await client.instruction(
            'core.feedback.submit',
            params,
            forwardCallOptions(context),
          );
        } catch (error) {
          normalizeRouteError(error, 'keyed', true);
        }
      },
    },
  };
}
