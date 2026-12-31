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
  AgentAuditEntry,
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
import { isReadLeaseLost } from './daemon-read-lease';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';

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

export function selectDaemonObservabilityRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_OBSERVABILITY_READ_PLATFORMS[platform] === true
  );
}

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
  read: (session: ElectronDaemonClient, signal: AbortSignal) => Promise<T>,
  signal: AbortSignal = owner.signal,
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
    return await read(session, signal);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

function payloadOf(
  error: unknown,
): CanopyOperationError['payload'] | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

export function readsObservabilityInProcess(error: unknown): boolean {
  return payloadOf(error)?.kind === 'capability_unavailable';
}

function sameState(
  before: ObservabilityReadRouteState,
  after: ObservabilityReadRouteState,
): boolean {
  return !after.pendingWrites && after.generation === before.generation;
}

const DEADLINE_EXPIRED: unique symbol = Symbol('deadline expired');

type DaemonOutage = 'fail_closed' | 'in_process';

async function readObservabilityOnDaemon<T>(
  readState: () => ObservabilityReadRouteState,
  read: (
    session: ElectronDaemonClient,
    signal: AbortSignal,
  ) => Promise<T | null>,
  inProcess: () => Promise<T>,
  outage: DaemonOutage = 'fail_closed',
  deadlineMs?: number,
): Promise<T> {
  if (!selectDaemonObservabilityRead()) return inProcess();
  const before = readState();
  if (before.pendingWrites) return inProcess();
  const unavailable = (): Promise<T> =>
    outage === 'in_process'
      ? inProcess()
      : Promise.reject(observabilityReadUnavailable());
  if (getElectronDaemonHealth().isLatched()) return unavailable();
  let value: T | null;
  const budget = deadlineMs === undefined ? undefined : new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired =
    budget === undefined
      ? null
      : new Promise<typeof DEADLINE_EXPIRED>((resolve) => {
          timer = setTimeout(() => {
            budget.abort();
            resolve(DEADLINE_EXPIRED);
          }, deadlineMs);
          timer.unref?.();
        });
  try {
    const attempt = onSession(read, budget?.signal);
    if (expired === null) {
      value = await attempt;
    } else {
      attempt.catch(() => undefined);
      const raced = await Promise.race([attempt, expired]);
      if (raced === DEADLINE_EXPIRED) return await inProcess();
      value = raced;
    }
  } catch (error) {
    if (outage === 'in_process' && budget?.signal.aborted === true)
      return await inProcess();
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('observability_reads', reason);
      return await unavailable();
    }
    if (isReadLeaseLost(error)) return await unavailable();
    if (readsObservabilityInProcess(error)) return await inProcess();
    const refusal = payloadOf(error)?.kind;
    if (
      outage === 'in_process' &&
      (refusal === 'unavailable' ||
        refusal === 'resource_exhausted' ||
        refusal === 'deadline_exceeded')
    )
      return await inProcess();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  } finally {
    clearTimeout(timer);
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

export const OVERVIEW_DAEMON_DEADLINE_MS = 5_000;

function withoutHistoryContext(
  entry: AgentAuditEntry,
  saved: AgentAuditEntry | undefined,
): AgentAuditEntry {
  const savedContext =
    saved?.id === entry.id ? saved.contextWorkspaceId : undefined;
  if (entry.contextWorkspaceId === savedContext) return entry;
  const projected = { ...entry };
  if (savedContext === undefined) delete projected.contextWorkspaceId;
  else projected.contextWorkspaceId = savedContext;
  return projected;
}

export function routeObservabilityReadsOnDaemon(
  model: ObservabilityReadModel,
  readState: () => ObservabilityReadRouteState,
  enrichHistoryPage: (
    page: AgentAuditHistoryResponse,
  ) => Promise<AgentAuditHistoryResponse>,
): ObservabilityReadModel {
  return {
    loadAuditOverview: () => model.loadAuditOverview(),
    readAuditOverview: (prepare) => {
      const deadlineAt = new Date(
        Date.now() + OVERVIEW_DAEMON_DEADLINE_MS,
      ).toISOString();
      return readObservabilityOnDaemon(
        readState,
        async (session, signal) => {
          const response = await session.query(
            'core.observability.summary.get',
            { kind: 'overview' },
            { signal, metadata: { deadlineAt } },
          );
          if (response.kind !== 'overview') return null;
          const { overview } = response;
          const page = await enrichHistoryPage({
            entries: overview.recentEntries,
          });
          const enriched = {
            ...overview,
            recentEntries: page.entries.map((entry, index) =>
              withoutHistoryContext(entry, overview.recentEntries[index]),
            ),
          };
          await prepare?.(enriched);
          return enriched;
        },
        async () => {
          if (prepare) await prepare(model.loadAuditOverview());
          return model.loadAuditOverview();
        },
        'in_process',
        OVERVIEW_DAEMON_DEADLINE_MS,
      );
    },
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
