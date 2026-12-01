// ---------------------------------------------------------------------------
// A pipeline watcher's look at its cloud runs (CAN-6339, plan CP-41; pauses
// and later runs CAN-6391, plan CP-49), read through
// `worker.pipeline.execution.get` and `.list` as the watcher's owner, so the
// run owner policy applies on every look as it does to any read.
// ---------------------------------------------------------------------------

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

/**
 * What a look learned for the watcher to keep: the live runs a look at
 * later runs found (`tracked`), and the reported pauses of the runs it saw
 * (`reported`), with the pause it fires on, recorded as it fires.
 */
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
  /** The run ended with a status the watcher does not watch for. */
  | { readonly kind: 'unwatched' }
  | { readonly kind: 'unavailable' };

/** What the observation reads of a claimed run watcher. */
export interface RunWatcherClaim {
  readonly externalId: string;
  readonly ownerUserId: number;
  readonly destinationChatExternalId: string;
  /** The destination chat's project and task, whose runs a watcher follows. */
  readonly workspaceExternalId: string;
  readonly targetWorktreeExternalId: string | null;
  readonly targetOperationId: string | null;
  readonly targetPipelineId: string | null;
  readonly armedAt: Date | null;
  readonly targetTerminalStatuses: readonly string[];
  readonly reportedPauseKeys: readonly string[];
  readonly trackedRunIds: readonly string[];
}

/**
 * The owner's web core session, as the destination chat's agent, and the
 * owner the chat's project runs as.
 */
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
  // Loaded lazily: the web core's handlers load the whole server graph.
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

/**
 * The owner's reach into the runs its destination chat's task started: the
 * runs of its project's owner whose agent initiator names that project and
 * task, as a cloud chat's execution actions reach them.
 */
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
    // A later-runs look pages only the runs this project could start.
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

/** The run as its owner reads it, or null when that read is refused. */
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

/** The watcher's filter: its statuses, and the pauses it already reported. */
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

/** The runs whose latest reported pause a watcher keeps, at most. */
const REPORTED_PAUSES_KEPT = 256;

/**
 * The reported pauses to keep after a look: those of the runs it saw, so a
 * run still in view never loses its entry to other runs' pauses, and the
 * pause it fires on in place of its run's earlier one.
 */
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

/** A look that found something to report, as the event the watcher fires. */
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

/**
 * The watcher's runs' state: `fire` when a run paused in a way the watcher
 * has not reported, when a run ended with a watched status, or once a
 * watched run can no longer be read by its owner (`unavailable` in the
 * event); `unwatched` when the watched run ended with another status;
 * `wait` otherwise; `unavailable` (look again later) when the read failed
 * for any other reason, such as the rollout flag being off.
 *
 * A watcher without a run follows the runs its chat's task started since it
 * was armed: a run that ended with an unwatched status is passed over, and
 * the watcher waits for another.
 */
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
