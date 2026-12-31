import 'server-only';
import {
  lookAtLaterCloudRuns,
  lookAtWatchedCloudRun,
  type CloudRunAccess,
  type CloudRunTerminalStatus,
  type CloudRunWatchFilter,
  type CloudRunWatchLook,
} from '@canopy/agent-actions';
import {
  WorkerPipelineExecutionGetResultSchema,
  type WorkerPipelineExecutionView,
} from '@canopy/protocol/canopy-core';
import { getDefaultBrand, resolveBrandById } from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { WebCoreError } from '@/lib/web-core/operations';
import type { CloudPipelineWatcherFiredEvent } from './delivery';
import { reportedPauseEntry } from './service';

const logger = loggerFor('agent-actions/cloud-watchers');

export interface RunWatchProgress {
  readonly tracked?: readonly string[];
  readonly reported?: readonly string[];
}

export type RunObservation =
  | ({
      readonly kind: 'fire';
      readonly event: CloudPipelineWatcherFiredEvent;
    } & RunWatchProgress)
  | ({ readonly kind: 'wait' } & RunWatchProgress)
  | { readonly kind: 'unwatched' }
  | { readonly kind: 'unavailable' };

export interface RunWatcherClaim {
  readonly externalId: string;
  readonly ownerUserId: number;
  readonly destinationChatExternalId: string;
  readonly workspaceExternalId: string;
  readonly targetWorktreeExternalId: string | null;
  readonly targetOperationId: string | null;
  readonly targetPipelineId: string | null;
  readonly armedAt: Date | null;
  readonly targetTerminalStatuses: readonly string[];
  readonly reportedPauseKeys: readonly string[];
  readonly trackedRunIds: readonly string[];
}

async function ownerSession(
  claim: RunWatcherClaim,
): Promise<{ readonly session: WebCoreSession; readonly runOwner: string }> {
  const chat = await prisma.cloudChat.findFirst({
    where: { externalId: claim.destinationChatExternalId },
    select: {
      catalogBrand: { select: { key: true } },
      workspace: {
        select: { ownerOrganization: { select: { externalId: true } } },
      },
    },
  });
  const key = chat?.catalogBrand?.key;
  const brand =
    (key === undefined ? null : resolveBrandById(key)) ?? getDefaultBrand();
  const [{ webAgentCoreSessionFor }, { projectRunOwner }] = await Promise.all([
    import('../agent-core-session'),
    import('../web-pipelines-port'),
  ]);
  const session = await webAgentCoreSessionFor({
    userId: claim.ownerUserId,
    chatId: claim.destinationChatExternalId,
    brandId: brand.id,
  });
  return {
    session,
    runOwner: projectRunOwner(
      chat?.workspace.ownerOrganization?.externalId ?? null,
      session,
    ),
  };
}

async function ownerAccess(claim: RunWatcherClaim): Promise<CloudRunAccess> {
  const [{ session, runOwner }, { callWebCoreOperation }] = await Promise.all([
    ownerSession(claim),
    import('@/lib/web-core/in-process'),
  ]);
  return {
    call: (method, params, result) =>
      callWebCoreOperation(session, method, params, result),
    payloadOf: (error) =>
      error instanceof WebCoreError ? error.payload : null,
    owner: runOwner,
    reaches: (view) => {
      const initiator = view.detail?.initiation.initiator;
      return (
        initiator?.kind === 'agent' &&
        initiator.chat.projectId === claim.workspaceExternalId &&
        initiator.chat.worktreeId === claim.targetWorktreeExternalId
      );
    },
    notFoundMessage: (executionId) =>
      `No workflow run this chat started has the id ${executionId}.`,
  };
}

async function readRun(
  access: CloudRunAccess,
  operationId: string,
): Promise<WorkerPipelineExecutionView | null> {
  try {
    return await access.call(
      'worker.pipeline.execution.get',
      { executionId: operationId, detail: true },
      WorkerPipelineExecutionGetResultSchema,
    );
  } catch (error) {
    const payload = access.payloadOf(error);
    if (
      payload !== null &&
      (payload.kind === 'not_found' || payload.kind === 'permission_denied')
    )
      return null;
    throw error;
  }
}

function watchFilter(claim: RunWatcherClaim): CloudRunWatchFilter {
  const reported = new Set(claim.reportedPauseKeys);
  return {
    terminalStatuses: claim.targetTerminalStatuses.filter(
      (status): status is CloudRunTerminalStatus =>
        status === 'success' || status === 'failure' || status === 'cancelled',
    ),
    reported: (executionId, pauseKey) =>
      reported.has(reportedPauseEntry(executionId, pauseKey)),
    ...(claim.armedAt === null ? {} : { armedAt: claim.armedAt.toISOString() }),
  };
}

const REPORTED_PAUSES_KEPT = 256;

function reportedAfter(
  claim: RunWatcherClaim,
  inView: readonly string[],
  look: CloudRunWatchLook,
): string[] {
  const seen = new Set(inView.map((id) => id.toLowerCase()));
  const runOf = (entry: string): string => entry.split(':')[0] ?? '';
  const fired =
    look.kind === 'paused'
      ? reportedPauseEntry(look.view.execution.executionId, look.pauseKey)
      : null;
  const firedRun = fired === null ? null : runOf(fired);
  return [
    ...claim.reportedPauseKeys.filter(
      (entry) => seen.has(runOf(entry)) && runOf(entry) !== firedRun,
    ),
    ...(fired === null ? [] : [fired]),
  ].slice(-REPORTED_PAUSES_KEPT);
}

function firedEvent(
  look: Extract<CloudRunWatchLook, { kind: 'paused' | 'ended' }>,
  now: Date,
): CloudPipelineWatcherFiredEvent {
  const { execution } = look.view;
  const base = {
    scope: 'global',
    executionId: execution.executionId,
    pipelineId: execution.pipelineId,
    pipelineName: execution.name,
    receivedAt: now.toISOString(),
  } as const;
  if (look.kind === 'paused')
    return {
      ...base,
      status: 'paused',
      pendingPauseCount: execution.pendingPauseCount,
      pauseKey: look.pauseKey,
    };
  return {
    ...base,
    status: look.status,
    ...(execution.error === null ? {} : { error: execution.error }),
    ...(execution.completedAt === null
      ? {}
      : { completedAt: execution.completedAt }),
  };
}

export async function observeCloudRun(
  claim: RunWatcherClaim,
  now: Date,
): Promise<RunObservation> {
  const operationId = claim.targetOperationId;
  const since = claim.armedAt;
  let look: CloudRunWatchLook;
  let tracked: readonly string[] | undefined;
  let inView: readonly string[];
  try {
    const access = await ownerAccess(claim);
    if (operationId === null) {
      if (since === null) return { kind: 'unavailable' };
      const later = await lookAtLaterCloudRuns(
        access,
        {
          since: since.toISOString(),
          ...(claim.targetPipelineId === null
            ? {}
            : { pipelineId: claim.targetPipelineId }),
          tracked: claim.trackedRunIds,
        },
        watchFilter(claim),
      );
      if (!later.complete)
        logger.warn('cloud agent watcher left later runs unread', {
          watcherId: claim.externalId,
        });
      ({ look, tracked, inView } = later);
    } else {
      const run = await readRun(access, operationId);
      if (run === null)
        return {
          kind: 'fire',
          event: {
            scope: 'global',
            executionId: operationId,
            pipelineId: operationId,
            pipelineName: 'Workflow',
            status: 'unavailable',
            receivedAt: now.toISOString(),
          },
        };
      look = lookAtWatchedCloudRun(run, watchFilter(claim));
      inView = [operationId];
    }
  } catch (error) {
    logger.warn('cloud agent watcher run unavailable', {
      watcherId: claim.externalId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: 'unavailable' };
  }
  const keep = {
    ...(tracked === undefined ? {} : { tracked }),
    reported: reportedAfter(claim, inView, look),
  };
  if (look.kind === 'live') return { kind: 'wait', ...keep };
  if (look.kind === 'unwatched') return { kind: 'unwatched' };
  return { kind: 'fire', event: firedEvent(look, now), ...keep };
}
