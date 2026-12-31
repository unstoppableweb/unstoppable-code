import { randomUUID } from 'node:crypto';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import {
  WORKER_CODE_GRAPH_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyQueryParams,
  type CanopyQueryResult,
  type WorkerCodeGraphBuildParams,
  type WorkerCodeGraphBuildResult,
  type WorkerCodeGraphGenerationReport,
  type WorkerCodeGraphQueryParams,
  type WorkerCodeGraphQueryResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { recordDaemonRoute } from '../canopy-runtime/daemon-route-telemetry';
import {
  currentDaemonCodeGraphRoute,
  type DaemonCodeGraphRouteOutcome,
} from './daemon-code-graph-route-context';
import { getDaemonCodeGraphQueue } from '../canopy-runtime/daemon-code-graph-queue';
import { installDaemonCodeGraphBuildStatusHost } from './daemon-code-graph-build-status';
import { desktopDaemonCodeGraphBuildStatusHost } from './daemon-code-graph-build-status-host';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isCodeGraphAvailableForWorkspace } from '../lib/code-graph-availability';
import { recordCodeGraphGenerationReport } from '../lib/code-graph-generation-report';
import { recordRealisticStartupPerformanceEvent } from '../lib/realistic-startup-performance';
import { codeGraphReadRecorders } from './read-recorders';
import {
  codeGraphGenerationReportOf,
  codeGraphReadReportOf,
  codeGraphUnavailableError,
  recordCodeGraphReadReport,
} from '@canopy/core-runtime/node/code-graph';
import { CanopyClientError } from '@canopy/core-client';

export const DAEMON_CODE_GRAPH_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface DaemonCodeGraphRouteContext {
  readonly localWindow: boolean;
}

export interface DaemonCodeGraphRouteInput {
  readonly platform: PlatformOperatingSystem | null;
  readonly context: DaemonCodeGraphRouteContext | undefined;
  readonly daemonLatched: boolean;
}

export function daemonCodeGraphRouteExclusion(
  input: DaemonCodeGraphRouteInput,
): 'platform' | 'caller' | 'latched' | null {
  if (!isDaemonCodeGraphPlatformEligible(input.platform)) return 'platform';
  if (input.context?.localWindow !== true) return 'caller';
  if (input.daemonLatched) return 'latched';
  return null;
}

function isDaemonCodeGraphPlatformEligible(
  platform: PlatformOperatingSystem | null,
): boolean {
  return platform !== null && DAEMON_CODE_GRAPH_PLATFORMS[platform] === true;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonCodeGraphExclusion(
  context: DaemonCodeGraphRouteContext | undefined,
): 'platform' | 'caller' | 'latched' | null {
  return daemonCodeGraphRouteExclusion({
    platform: hostPlatform(),
    context,
    daemonLatched: getElectronDaemonHealth().isLatched(),
  });
}

export function selectDaemonCodeGraphForMain(workspaceId: string): boolean {
  return selectDaemonCodeGraphForMainExclusion(workspaceId) === null;
}

export const DAEMON_AGENT_CODE_GRAPH_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export function selectDaemonAgentCodeGraphReadExclusion(
  workspaceId: string,
): 'platform' | 'latched' | 'workspace' | 'unavailable' | null {
  const platform = hostPlatform();
  if (
    platform === null ||
    DAEMON_AGENT_CODE_GRAPH_READ_PLATFORMS[platform] !== true
  )
    return 'platform';
  return selectDaemonCodeGraphForMainExclusion(workspaceId);
}

export function selectDaemonCodeGraphForMainExclusion(
  workspaceId: string,
): 'platform' | 'latched' | 'workspace' | 'unavailable' | null {
  if (!isDaemonCodeGraphPlatformEligible(hostPlatform())) return 'platform';
  if (getElectronDaemonHealth().isLatched()) return 'latched';
  if (
    workspaceId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    workspaceId === CODE_REVIEW_CHAT_PROJECT_ID
  )
    return 'workspace';
  if (!isCodeGraphAvailableForWorkspace(workspaceId)) return 'unavailable';
  return null;
}

export function noteDaemonCodeGraphBuildExcluded(
  exclusion: 'platform' | 'caller' | 'latched' | 'workspace' | 'unavailable',
): void {
  recordDaemonRoute('code_graph', exclusion);
}

export function noteDaemonCodeGraphBuildSettled(
  outcome: DaemonCodeGraphRouteOutcome,
): void {
  recordDaemonRoute(
    'code_graph',
    outcome === 'fallback' ? 'unreachable' : outcome,
  );
}

export function noteDaemonCodeGraphFallback(error: unknown): boolean {
  const reason = daemonUnreachableReason(error);
  if (reason === null) return false;
  getElectronDaemonHealth().noteFallback('code_graph', reason);
  return true;
}

const owner = new AbortController();

async function client(windowSummary = false): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('code_graph', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    if (!windowSummary) throw error;
    throw markUnreachable(
      new Error('Code Graph host setup failed'),
      'host_unavailable',
    );
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:code-graph',
    authorityId,
    interfaceKind: 'desktop',
    grants: [WORKER_CODE_GRAPH_GRANTS.read, WORKER_CODE_GRAPH_GRANTS.write],
  };
  const session = await getElectronDaemonConnections().get(
    caller,
    owner.signal,
  );
  getDaemonCodeGraphQueue().observe(session);
  getDaemonCodeGraphQueue().followLeases(onElectronDaemonLeaseActive);
  installDaemonCodeGraphBuildStatusHost(
    desktopDaemonCodeGraphBuildStatusHost,
  ).observe(session);
  return session.client;
}

export async function connectDaemonCodeGraphQueue(): Promise<ElectronDaemonClient> {
  if (getElectronDaemonHealth().isLatched()) throw codeGraphUnavailableError();
  return client();
}

const built = new Map<string, { workspaceId: string; worktreeId: string }>();

function worktreeKey(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}/${worktreeId}`;
}

export async function buildCodeGraphInDaemon(
  graphScope: WorkerCodeGraphBuildParams['graphScope'],
): Promise<WorkerCodeGraphBuildResult> {
  const worktreeId =
    graphScope.kind === 'worktree' ? graphScope.worktreeId : null;
  const key = worktreeKey(graphScope.workspaceId, worktreeId ?? '');
  const target = worktreeId && {
    workspaceId: graphScope.workspaceId,
    worktreeId,
  };
  if (target) built.set(key, target);
  const record = (report: WorkerCodeGraphGenerationReport | null): void => {
    if (report && worktreeId)
      recordCodeGraphGenerationReport({
        projectId: graphScope.workspaceId,
        worktreeId,
        report,
      });
  };
  let result: WorkerCodeGraphBuildResult;
  try {
    const session = await client();
    if (!isCodeGraphAvailableForWorkspace(graphScope.workspaceId))
      throw codeGraphUnavailableError();
    if (target) built.set(key, target);
    result = await session.instruction(
      'worker.codeGraph.build',
      { graphScope },
      { metadata: { idempotencyKey: randomUUID() } },
    );
  } catch (error) {
    record(
      error instanceof CanopyClientError
        ? codeGraphGenerationReportOf(error.payload.details)
        : null,
    );
    throw error;
  }
  if (result.kind === 'worktree') record(result.generation ?? null);
  if (result.kind === 'workspace_base')
    for (const { event, mode } of result.startupEvents ?? [])
      recordRealisticStartupPerformanceEvent(
        `startup:code-graph-base:${event}`,
        mode && { mode },
      );
  return result;
}

export async function drainDaemonCodeGraphWorktree(
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  const key = worktreeKey(workspaceId, worktreeId);
  if (!built.has(key) && !isDaemonCodeGraphPlatformEligible(hostPlatform()))
    return;
  try {
    await (
      await client()
    ).instruction(
      'worker.codeGraph.builds.cancel',
      { workspaceId, worktreeId },
      { metadata: { idempotencyKey: randomUUID() } },
    );
    built.delete(key);
  } catch {
    logMainProcessWarn('Daemon code graph builds were not drained.', {
      reason: 'daemon refused or unreachable',
    });
  }
}

export async function cancelUnavailableDaemonCodeGraphBuilds(
  isAvailable: (workspaceId: string) => boolean,
): Promise<void> {
  const targets = new Map(built);
  for (const item of getDaemonCodeGraphQueue().current()?.items ?? []) {
    const workspaceId = item.workspaceIds[0];
    if (
      item.graphScope === 'worktree' &&
      item.worktreeId !== null &&
      workspaceId !== undefined
    ) {
      targets.set(worktreeKey(workspaceId, item.worktreeId), {
        workspaceId,
        worktreeId: item.worktreeId,
      });
    }
  }
  const unavailable = Array.from(targets).filter(
    ([, target]) => !isAvailable(target.workspaceId),
  );
  if (unavailable.length === 0) return;
  for (const [key, target] of unavailable) built.set(key, target);
  let session: ElectronDaemonClient;
  try {
    session = await client();
  } catch {
    logMainProcessWarn('Daemon code graph builds were not cancelled.', {
      reason: 'daemon unreachable',
    });
    return;
  }
  await Promise.all(
    unavailable.map(async ([key, target]) => {
      try {
        await session.instruction(
          'worker.codeGraph.builds.cancel',
          { workspaceId: target.workspaceId, worktreeId: target.worktreeId },
          { metadata: { idempotencyKey: randomUUID() } },
        );
        if (built.get(key) === target) built.delete(key);
      } catch {
        logMainProcessWarn('Daemon code graph builds were not cancelled.', {
          reason: 'daemon refused or unreachable',
        });
      }
    }),
  );
}

export async function queryCodeGraphInDaemon(
  params: WorkerCodeGraphQueryParams,
): Promise<WorkerCodeGraphQueryResult> {
  const key =
    'kind' in params.scope
      ? `${params.scope.workspaceId}/`
      : worktreeKey(params.scope.workspaceId, params.scope.worktreeId);
  const session = await client(currentDaemonCodeGraphRoute()?.failClosed);
  let result: WorkerCodeGraphQueryResult;
  try {
    result = await session.query('worker.codeGraph.query', params);
  } catch (error) {
    const report =
      error instanceof CanopyClientError
        ? codeGraphReadReportOf(error.payload.details)
        : null;
    if (report) recordCodeGraphReadReport(report, key, codeGraphReadRecorders);
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
  const { read, ...answer } = result;
  if (read) recordCodeGraphReadReport(read, key, codeGraphReadRecorders);
  return answer;
}

type DaemonCodeGraphScopeRead =
  | 'worker.codeGraph.status.get'
  | 'worker.codeGraph.languages.validate';

export async function readCodeGraphScopeInDaemon<
  Name extends DaemonCodeGraphScopeRead,
>(
  operation: Name,
  params: CanopyQueryParams<Name>,
): Promise<CanopyQueryResult<Name>> {
  const session = await client();
  try {
    return await session.query(operation, params);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

export interface CodeGraphDaemonRoute {
  buildCodeGraphInDaemon: typeof buildCodeGraphInDaemon;
  queryCodeGraphInDaemon: typeof queryCodeGraphInDaemon;
  readCodeGraphScopeInDaemon: typeof readCodeGraphScopeInDaemon;
  cancelUnavailableDaemonCodeGraphBuilds: typeof cancelUnavailableDaemonCodeGraphBuilds;
  drainDaemonCodeGraphWorktree: typeof drainDaemonCodeGraphWorktree;
  noteDaemonCodeGraphFallback: typeof noteDaemonCodeGraphFallback;
}

export function createCodeGraphDaemonRoute(): CodeGraphDaemonRoute | null {
  if (!isDaemonCodeGraphPlatformEligible(hostPlatform())) return null;
  return {
    buildCodeGraphInDaemon,
    queryCodeGraphInDaemon,
    readCodeGraphScopeInDaemon,
    cancelUnavailableDaemonCodeGraphBuilds,
    drainDaemonCodeGraphWorktree,
    noteDaemonCodeGraphFallback,
  };
}
