import type {
  CanopyOrganizationSummary,
  CanopyTeamSummary,
  ListSharedOrganizationsRequest,
  ListSharedTeamsRequest,
} from '@canopy/execution-engine/types/pipeline';
import { BRAND } from '@canopy/brand/current';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { route, type Binding } from './daemon-shared-route';

/*
 * CAN-9910: every share dialog's organization and team pickers and the Run
 * dialog's cloud runs availability, read by core-daemon on its Cloud account
 * (core.pipeline.shared.organizations.list, core.pipeline.shared.teams.list,
 * core.pipeline.cloudRuns.availability.get). Each read is admitted exactly as
 * the shared workflow reads are (the same account, credential and custody
 * checks, retries and refusal projection); main keeps no copy of the answer.
 */

/** A dialog's bound (`withDialogReadBound`, CAN-9628). */
export interface DialogReadBound {
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  /** When `signal` ends the read, in epoch milliseconds. */
  readonly deadlineAt?: number;
}

const CLOUD_DISPLAY_NAME = `${BRAND.displayName} Cloud`;
const LOAD_FAILED = "Couldn't load teams or organizations. Try again.";

/** What a failed list says in any share dialog: skills, plugins, Agents... */
function neutralMessage(error: CanopyCloudClientError): string {
  switch (error.code) {
    case 'missing-api-key':
      return `${CLOUD_DISPLAY_NAME} API key is required.`;
    case 'network-error':
      return `Could not reach ${CLOUD_DISPLAY_NAME}. Check your connection and try again.`;
    case 'http-error':
      if (error.isValidatedServerError && error.status === 401)
        return `Log in to ${CLOUD_DISPLAY_NAME} again to share.`;
      if (error.isValidatedServerError && error.status === 403)
        return "You don't have permission to share with this audience.";
      return LOAD_FAILED;
    default:
      return LOAD_FAILED;
  }
}

/**
 * The shared workflow route words its failures for workflows; these lists
 * serve every share dialog. The code, status and validation, which the share
 * failure classifier reads, stay as they were.
 */
function neutral(error: unknown): unknown {
  // The base URL's own configuration message names no resource.
  if (
    !(error instanceof CanopyCloudClientError) ||
    error.code === 'cloud-not-configured'
  )
    return error;
  const projected = new CanopyCloudClientError(
    error.code,
    neutralMessage(error),
    error.status,
    undefined,
    undefined,
    error.isValidatedServerError,
    error.retryAfterMs,
  );
  projected.failedRead = true;
  return projected;
}

function timedOut(): CanopyCloudClientError {
  const error = new CanopyCloudClientError(
    'network-error',
    `${CLOUD_DISPLAY_NAME} request timed out.`,
  );
  error.failedRead = true;
  return error;
}

/** The daemon got a list this build cannot read: the Cloud was reached. */
function unreadable(): CanopyCloudClientError {
  const error = new CanopyCloudClientError('invalid-response', LOAD_FAILED);
  error.failedRead = true;
  return error;
}

function isUnreadable(error: unknown): boolean {
  if (!(error instanceof CanopyClientError)) return false;
  const { details } = error.payload;
  return (
    typeof details === 'object' &&
    details !== null &&
    'invalidCloudResult' in details &&
    details.invalidCloudResult === true
  );
}

type Send<T> = (
  client: ElectronDaemonClient,
  binding: Binding,
  signal: AbortSignal,
) => Promise<T>;

/**
 * One routed list read. A dialog's signal ends all of it: connecting, the
 * custody check and the route's retry waits as well as the daemon call. An
 * admission that outlives the dialog sends nothing.
 */
async function readList<T>(send: Send<T>, bound?: DialogReadBound): Promise<T> {
  const signal = bound?.signal;
  if (signal?.aborted) throw timedOut();
  // Listening before the route starts, so no abort during it is missed.
  let end: (error: Error) => void = () => undefined;
  const ended = new Promise<never>((_resolve, reject) => {
    end = reject;
  });
  const onAbort = (): void => end(timedOut());
  signal?.addEventListener('abort', onAbort, { once: true });
  // The route projects this refusal as an outage, so it is noted here.
  const last = { unreadable: false };
  const read = route<T>(
    undefined,
    { write: false },
    async (client, binding, connection) => {
      if (signal?.aborted) throw timedOut();
      try {
        return await send(
          client,
          binding,
          signal ? AbortSignal.any([connection, signal]) : connection,
        );
      } catch (error) {
        last.unreadable = isUnreadable(error);
        throw error;
      }
    },
  );
  try {
    return await Promise.race([read, ended]);
  } catch (error) {
    if (signal?.aborted) throw timedOut();
    throw last.unreadable ? unreadable() : neutral(error);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/** The daemon ends each Cloud attempt at the dialog's limit and retries it. */
function attemptLimit(bound?: DialogReadBound): { attemptTimeoutMs?: number } {
  return bound ? { attemptTimeoutMs: bound.timeoutMs } : {};
}

/** The admitted binding, with the dialog's end as the call's deadline. */
function bindingOf(
  binding: Binding,
  bound?: DialogReadBound,
): Binding & { _meta: { deadlineAt?: string } } {
  return bound?.deadlineAt === undefined
    ? binding
    : {
        ...binding,
        _meta: {
          ...binding._meta,
          deadlineAt: new Date(bound.deadlineAt).toISOString(),
        },
      };
}

export const pipelineShareTargetsDaemon = {
  organizations: (
    params: Pick<ListSharedOrganizationsRequest, 'q' | 'limit'>,
    bound?: DialogReadBound,
  ): Promise<{ data: CanopyOrganizationSummary[] }> =>
    readList(
      (client, binding, signal) =>
        client.query(
          'core.pipeline.shared.organizations.list',
          {
            ...(params.q ? { q: params.q } : {}),
            ...(params.limit !== undefined && { limit: params.limit }),
            ...attemptLimit(bound),
            ...bindingOf(binding, bound),
          },
          { signal },
        ),
      bound,
    ),
  teams: (
    params: Pick<ListSharedTeamsRequest, 'id' | 'q' | 'limit'>,
    bound?: DialogReadBound,
  ): Promise<{ data: CanopyTeamSummary[] }> =>
    readList(
      (client, binding, signal) =>
        client.query(
          'core.pipeline.shared.teams.list',
          {
            ...(params.id ? { id: params.id } : {}),
            ...(params.q ? { q: params.q } : {}),
            ...(params.limit !== undefined && { limit: params.limit }),
            ...attemptLimit(bound),
            ...bindingOf(binding, bound),
          },
          { signal },
        ),
      bound,
    ),
  /** Fails closed: any refusal or outage reads as no cloud runs. */
  cloudRunsAvailability: (): Promise<{ pipelineCloudRuns: boolean }> =>
    route(undefined, { write: false }, (client, binding, signal) =>
      client.query('core.pipeline.cloudRuns.availability.get', binding, {
        signal,
      }),
    ).catch(() => ({ pipelineCloudRuns: false })),
};
