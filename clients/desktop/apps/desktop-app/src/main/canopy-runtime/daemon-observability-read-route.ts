import { worktreeTranscriptScope } from '@canopy/core-runtime/node/audit-transcript';
import { readChatWorkspaceType } from './daemon-chat-archive-route';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { ObservabilityReadModel } from '@canopy/core-runtime/observability';
import {
  CORE_OBSERVABILITY_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  AgentAuditHistoryResponse,
  UsageMetricsRequest,
  UsageMetricsResponse,
  UsageMetricsViewRequest,
  UsageMetricsViewResponse,
  UsageTabSummaryRequest,
  UsageTabSummaryResponse,
  UsageTimeseriesRequest,
  UsageTimeseriesResponse,
} from '@canopy/protocol/observability';
import type { ObservabilityReadRouteState } from '../observability/service';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';

/**
 * Electron main's observability audit list, usage and tab summary reads on the
 * daemon (CAN-9905). On a selected host the daemon reads the flushed JSONL day
 * files under the same data root without writing, locking or pruning anything.
 * Electron main stays the single writer, so it answers in process whenever its
 * own state could make the daemon's answer differ: pending writes, open turns,
 * an in-flight flush, startup hydration or a generation change while the daemon
 * read was in flight. The daemon owns the audit list's scan, filters and
 * paging; main enriches each page it returns (Vault-checked workflow
 * transcript availability, CAN-9055; context workspace; current worktree
 * owners). Audit overview, unverified or open transcripts and the
 * audit events stream stay in process. A daemon that can't serve the read
 * (`capability_unavailable`) also reads in process. A daemon latched or found
 * unreachable, a session that closes under the read, or a lapsed lease fails
 * closed as `unavailable` and reads nothing in process (CAN-9913 PR 7.11d).
 */

/** Which hosts read observability audit lists, usage and tab summaries from the daemon. All desktop platforms select these reads. */
export const DAEMON_OBSERVABILITY_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: whether this host is selected. */
export function selectDaemonObservabilityRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_OBSERVABILITY_READ_PLATFORMS[platform] === true
  );
}

/** A selected read the daemon can't serve now; nothing runs in process. */
function observabilityReadUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

const owner = new AbortController();

async function onSession<T>(
  read: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  getElectronDaemonHealth().setConsumerEnabled('observability_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:observability-reads',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_OBSERVABILITY_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await read(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

const DAEMON_LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';

function payloadOf(
  error: unknown,
): CanopyOperationError['payload'] | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

/** A daemon that cannot serve the read. */
export function readsObservabilityInProcess(error: unknown): boolean {
  return payloadOf(error)?.kind === 'capability_unavailable';
}

/** A lapsed lease: the same request can be retried. */
function isLapsedLease(error: unknown): boolean {
  const payload = payloadOf(error);
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
  );
}

function sameState(
  before: ObservabilityReadRouteState,
  after: ObservabilityReadRouteState,
): boolean {
  return !after.pendingWrites && after.generation === before.generation;
}

async function readObservabilityOnDaemon<T>(
  readState: () => ObservabilityReadRouteState,
  read: (session: ElectronDaemonClient) => Promise<T | null>,
  inProcess: () => Promise<T>,
): Promise<T> {
  if (!selectDaemonObservabilityRead()) return inProcess();
  const before = readState();
  if (before.pendingWrites) return inProcess();
  if (getElectronDaemonHealth().isLatched())
    throw observabilityReadUnavailable();
  let value: T | null;
  try {
    value = await onSession(read);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('observability_reads', reason);
      throw observabilityReadUnavailable();
    }
    if (isLapsedLease(error)) throw observabilityReadUnavailable();
    if (readsObservabilityInProcess(error)) return inProcess();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  if (value === null || !sameState(before, readState())) {
    return inProcess();
  }
  return value;
}

export async function readAuditTranscriptOnDaemon(
  request: Parameters<ObservabilityReadModel['loadTranscript']>[0],
  readState: () => ObservabilityReadRouteState,
  local: () => ReturnType<ObservabilityReadModel['loadTranscript']>,
): ReturnType<ObservabilityReadModel['loadTranscript']> {
  const scope = worktreeTranscriptScope(request);
  if (!scope) return local();
  const type = await readChatWorkspaceType(scope.projectId).catch(
    () => undefined,
  );
  if (type !== 'single-repo' && type !== 'multi-repo') return local();
  return readObservabilityOnDaemon(
    readState,
    (session) =>
      session.query('core.observability.audit.transcript.get', request),
    local,
  );
}

/**
 * The desktop observability read model with audit list, usage and tab summary
 * reads routed to the daemon. `enrichHistoryPage` is main's projection of a
 * daemon audit page; it runs inside the read, so a write or purge that lands
 * while it runs sends the list back in process.
 */
export function routeObservabilityReadsOnDaemon(
  model: ObservabilityReadModel,
  readState: () => ObservabilityReadRouteState,
  enrichHistoryPage: (
    page: AgentAuditHistoryResponse,
  ) => Promise<AgentAuditHistoryResponse>,
): ObservabilityReadModel {
  return {
    loadAuditOverview: () => model.loadAuditOverview(),
    loadHistory: (request) =>
      readObservabilityOnDaemon(
        readState,
        async (session) =>
          enrichHistoryPage(
            await session.query('core.observability.audit.list', request),
          ),
        () => model.loadHistory(request),
      ),
    loadTranscript: (request) => model.loadTranscript(request),
    loadUsageTimeseries: (
      request: UsageTimeseriesRequest,
    ): Promise<UsageTimeseriesResponse> =>
      readObservabilityOnDaemon(
        readState,
        async (session) => {
          const response = await session.query(
            'core.observability.usage.query',
            { kind: 'timeseries', request },
          );
          return response.kind === 'timeseries' ? response.result : null;
        },
        () => model.loadUsageTimeseries(request),
      ),
    loadUsageMetrics: (
      request: UsageMetricsRequest,
    ): Promise<UsageMetricsResponse> =>
      readObservabilityOnDaemon(
        readState,
        async (session) => {
          const response = await session.query(
            'core.observability.usage.query',
            { kind: 'metrics', request },
          );
          return response.kind === 'metrics' ? response.result : null;
        },
        () => model.loadUsageMetrics(request),
      ),
    loadUsageMetricsView: (
      request: UsageMetricsViewRequest,
    ): Promise<UsageMetricsViewResponse> =>
      readObservabilityOnDaemon(
        readState,
        async (session) => {
          const response = await session.query(
            'core.observability.usage.query',
            { kind: 'view', request },
          );
          return response.kind === 'view' ? response.result : null;
        },
        () => model.loadUsageMetricsView(request),
      ),
    loadUsageTabSummary: (
      request: UsageTabSummaryRequest,
    ): Promise<UsageTabSummaryResponse> =>
      readObservabilityOnDaemon(
        readState,
        async (session) => {
          const response = await session.query(
            'core.observability.summary.get',
            { kind: 'tab', request },
          );
          return response.kind === 'tab' ? response.result : null;
        },
        () => model.loadUsageTabSummary(request),
      ),
    getRetentionDays: () => model.getRetentionDays(),
    subscribe: (listener) => model.subscribe(listener),
  };
}
