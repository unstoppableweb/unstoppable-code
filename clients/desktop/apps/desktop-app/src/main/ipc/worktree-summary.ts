import type { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  WORKTREE_SUMMARY_BATCH_SIZE_LIMIT,
  type WorktreeSummaryData,
  type WorktreeSummaryLoadBatchRequest,
  type WorktreeSummaryLoadBatchResponse,
  type WorktreeSummaryLoadRequest,
  type WorktreeSummaryRefreshRequest,
} from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { getActiveDesktopRuntimeIfAccepting } from '../canopy-runtime/desktop-runtime';
import {
  readWorktreeSummaryBatchInDaemon,
  readWorktreeSummaryBatchInDaemonFailClosed,
  readWorktreeSummaryInDaemon,
  readWorktreeSummaryInDaemonFailClosed,
} from '../canopy-runtime/daemon-worktree-read-route';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readWorktreeSummary } from '../lib/worktree-summary-persistence';
import { validateId } from '../lib/validation';
import { registerIpcHandler } from './register';
import { refreshWorktreeSummary } from '../services/worktree-summary-service';
import { assertSummaryRefreshAuthorized } from '../services/chat-dispatch-authorization';
import {
  isRemoteBridgeSender,
  remoteBridgeCommitGuard,
} from '../remote-control/host/bridge-window';

const SUMMARY_BATCH_CONCURRENCY = 8;
const DAEMON_FALLBACK_WARN_INTERVAL_MS = 5 * 60 * 1000;
const lastDaemonSummaryWarnByKey = new Map<string, number>();

function warnDaemonSummaryFallback(channel: string, error: unknown): void {
  const errorKey = error instanceof Error ? error.name : typeof error;
  const key = `${channel}:${errorKey}`;
  const now = Date.now();
  const last = lastDaemonSummaryWarnByKey.get(key) ?? 0;
  if (now - last < DAEMON_FALLBACK_WARN_INTERVAL_MS) return;
  lastDaemonSummaryWarnByKey.set(key, now);
  logMainProcessWarn(
    `[${channel}] daemon summary read failed unexpectedly, falling back in-process`,
    error,
  );
}

const SUMMARY_LOAD_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-summary-load',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.summary.read'],
};

/**
 * CAN-4114: a projection of core.summary.get. Only while the desktop core is
 * not accepting requests does it read the summary file directly.
 */
async function loadWorktreeSummary(
  projectId: string,
  worktreeId: string,
): Promise<WorktreeSummaryData | null> {
  const runtime = getActiveDesktopRuntimeIfAccepting();
  if (!runtime) return readWorktreeSummary(projectId, worktreeId);
  const { legacyResult } = await runtime.querySummaryForLegacyIpc(
    { scope: { workspaceId: projectId, worktreeId } },
    { caller: SUMMARY_LOAD_CALLER },
  );
  return legacyResult;
}

function summaryKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

async function readWorktreeSummaryBatch(
  requests: WorktreeSummaryLoadRequest[],
): Promise<WorktreeSummaryLoadBatchResponse> {
  const uniqueRequests = Array.from(
    new Map(
      requests.map((request) => [
        summaryKey(request.projectId, request.worktreeId),
        request,
      ]),
    ).values(),
  );
  const response: WorktreeSummaryLoadBatchResponse = {};
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (nextIndex < uniqueRequests.length) {
      const request = uniqueRequests[nextIndex];
      nextIndex += 1;
      if (!request) {
        return;
      }
      response[summaryKey(request.projectId, request.worktreeId)] =
        await loadWorktreeSummary(request.projectId, request.worktreeId);
    }
  };

  await Promise.all(
    Array.from(
      {
        length: Math.min(SUMMARY_BATCH_CONCURRENCY, uniqueRequests.length),
      },
      () => worker(),
    ),
  );
  return response;
}

export function registerWorktreeSummaryHandlers(
  getWindow: () => BrowserWindow | null,
): void {
  registerIpcHandler<[WorktreeSummaryLoadRequest], WorktreeSummaryData | null>(
    IPC_CHANNELS.worktreeSummaryLoad,
    async (event, request) => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      // Cowork workspaces have summaries too (workspaces/{id}/summaries/
      // home.json); the scheduler summarizes folder activity instead of git
      // diffs for them. CAN-9912 routes eligible workspace reads to the daemon.
      // This computer's own windows fail closed on a daemon outage
      // (unavailable); Remote Control keeps its path (CAN-9913 PR 7.11g).
      if (!isRemoteBridgeSender(event.sender)) {
        return readWorktreeSummaryInDaemonFailClosed(
          request.projectId,
          request.worktreeId,
          () => loadWorktreeSummary(request.projectId, request.worktreeId),
        );
      }
      return readWorktreeSummaryInDaemon(
        request.projectId,
        request.worktreeId,
        () => loadWorktreeSummary(request.projectId, request.worktreeId),
        (error) =>
          warnDaemonSummaryFallback(IPC_CHANNELS.worktreeSummaryLoad, error),
      );
    },
  );

  registerIpcHandler<
    [WorktreeSummaryLoadBatchRequest],
    WorktreeSummaryLoadBatchResponse
  >(IPC_CHANNELS.worktreeSummaryLoadBatch, async (event, request) => {
    if (
      !request ||
      !Array.isArray(request.worktrees) ||
      request.worktrees.length > WORKTREE_SUMMARY_BATCH_SIZE_LIMIT
    ) {
      throw new Error('invalid-summary-batch');
    }
    for (const worktree of request.worktrees) {
      validateId(worktree.projectId, 'projectId');
      validateId(worktree.worktreeId, 'worktreeId');
    }
    if (!isRemoteBridgeSender(event.sender)) {
      return readWorktreeSummaryBatchInDaemonFailClosed(request.worktrees, () =>
        readWorktreeSummaryBatch(request.worktrees),
      );
    }
    return readWorktreeSummaryBatchInDaemon(
      request.worktrees,
      () => readWorktreeSummaryBatch(request.worktrees),
      (error) =>
        warnDaemonSummaryFallback(IPC_CHANNELS.worktreeSummaryLoadBatch, error),
    );
  });

  registerIpcHandler<[WorktreeSummaryRefreshRequest], void>(
    IPC_CHANNELS.worktreeSummaryRefresh,
    (event, request) => {
      // Another computer's Refresh starts a model run here, so it goes only
      // while its pairing holds: checked as it is scheduled, and again as the
      // schedule admits it, which can wait behind another request (CAN-8903).
      const canCommit = remoteBridgeCommitGuard(event.sender);
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      assertSummaryRefreshAuthorized(canCommit);
      return refreshWorktreeSummary(
        request.projectId,
        request.worktreeId,
        getWindow,
        canCommit && ((): void => assertSummaryRefreshAuthorized(canCommit)),
      );
    },
  );
}
