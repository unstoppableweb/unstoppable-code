// ---------------------------------------------------------------------------
// The production cloud schedules (CAN-6914, plan CP-46): the Prisma store,
// the schedule's person's session, the cloud projects and worktrees its
// destination names (through the cloud host steps' ports, CAN-6780), the
// workflow as the run will read it, and the cloud run service's start.
// ---------------------------------------------------------------------------

import 'server-only';
import { getDefaultBrand } from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import type { WebCoreSession } from './connections';
import { cloudPipelineRunsEnabled } from './cloud-pipeline-flag';
import {
  PRISMA_CLOUD_RUN_DEFINITION_SOURCES,
  PROJECT_DEFINITION_PREFIX,
  createCloudRunDefinitionGet,
} from './cloud-run-definitions';
import {
  CloudHostRefusal,
  ownedCloudHostProject,
  type CloudHostPerson,
} from './cloud-run-host-actions';
import { PRISMA_CLOUD_RUN_HOST_PORTS } from './cloud-run-host-ports';
import { operationOwnerOf, runOwnerContext } from './cloud-run-owner-policy';
import { cloudRunAccountOf } from './cloud-run-service';
import {
  PRISMA_CLOUD_RUN_WORKFLOW_SNAPSHOTS,
  withWorkflowSnapshots,
} from './cloud-run-workflow-snapshots';
import { PRISMA_CLOUD_SCHEDULE_STORE } from './cloud-schedule-store';
import {
  CloudScheduleRefusal,
  cloudScheduleWorkflowFactsOf,
  createCloudSchedules,
  type CloudScheduleDestinations,
  type CloudSchedules,
} from './cloud-schedules';

const log = loggerFor('cloud-schedules');

async function sessionFor(
  userId: number,
  firingId: string,
): Promise<WebCoreSession | null> {
  // Loaded lazily: the account loader brings in the whole auth graph.
  const { loadCurrentAccountUser } =
    await import('@/lib/account/auth-gate-service');
  const user = await loadCurrentAccountUser(userId);
  if (user === null) return null;
  // Loaded lazily: the in-process gates load the whole web core manifest.
  const { cloudScheduleWebCoreSession } = await import('./in-process');
  return cloudScheduleWebCoreSession({
    firingId,
    user,
    brandId: getDefaultBrand().id,
  });
}

/** The session's person, as the host ports act for them. */
function personOf(session: WebCoreSession): Promise<CloudHostPerson | null> {
  return PRISMA_CLOUD_RUN_HOST_PORTS.person(session.principalId);
}

/** The cloud projects and worktrees a schedule's destination names. */
const DESTINATIONS: CloudScheduleDestinations = {
  async project(session, runOwner, projectId) {
    const person = await personOf(session);
    if (person === null) return null;
    try {
      // The project must be the run owner's own (D10), as a run's host
      // steps check it.
      const { project } = await ownedCloudHostProject(
        PRISMA_CLOUD_RUN_HOST_PORTS,
        { executionId: 'cloud-schedule', owner: runOwner, person },
        projectId,
      );
      return { kind: project.kind === 'COWORK' ? 'cowork' : 'repository' };
    } catch (error) {
      if (
        error instanceof CloudHostRefusal &&
        error.failureReason === 'not_found'
      )
        return null;
      throw error;
    }
  },

  async worktree(session, projectId, worktreeId) {
    const person = await personOf(session);
    if (person === null) return null;
    const worktree = await PRISMA_CLOUD_RUN_HOST_PORTS.worktree(
      person,
      projectId,
      worktreeId,
    );
    if (worktree === null) return null;
    const statuses = worktree.setups.map((setup) =>
      setup.timedOut ? 'failed' : setup.status,
    );
    return {
      state: worktree.state,
      setup: statuses.some(
        (status) => status === 'failed' || status === 'blocked',
      )
        ? 'failed'
        : statuses.some((status) => status !== 'succeeded')
          ? 'pending'
          : 'succeeded',
    };
  },

  async task(session, projectId, taskId) {
    const person = await personOf(session);
    if (person === null) return false;
    return (
      (await PRISMA_CLOUD_RUN_HOST_PORTS.taskItem(
        person,
        projectId,
        taskId,
      )) !== null
    );
  },

  async createWorktree(session, create) {
    const person = await personOf(session);
    if (person === null)
      throw new CloudScheduleRefusal(
        "The schedule's person can't create worktrees now.",
        'core.pipeline.targetUnavailable',
      );
    try {
      const { worktreeId } = await PRISMA_CLOUD_RUN_HOST_PORTS.createWorktree(
        person,
        {
          projectId: create.projectId,
          key: create.key,
          ...(create.baseWorktreeId === undefined
            ? {}
            : { baseWorktreeId: create.baseWorktreeId }),
        },
      );
      return worktreeId;
    } catch (error) {
      // A limit that asks for the same create again later (the account's
      // fresh sandboxes, a create in progress) retries with the firing's
      // backoff under the same key; only a lasting refusal ends the slot.
      if (error instanceof CloudHostRefusal && !error.retryable)
        throw new CloudScheduleRefusal(
          error.message,
          'core.pipeline.targetUnavailable',
        );
      throw error;
    }
  },

  async worktreeIdFor(session, key) {
    // As `createWebCoreWorktree` names a keyed create's worktree. Loaded
    // lazily, as the worktree create itself is.
    const { webCoreDerivedId } = await import('./workspace-lifecycle');
    return webCoreDerivedId(
      session.principalId,
      'core.worktree.create',
      key,
      'worktree',
    );
  },

  async removeWorktree(session, projectId, worktreeId) {
    const person = await personOf(session);
    if (person === null) return 'pending';
    const { getCloudWorktree, setCloudWorktreeLifecycle } =
      await import('@/lib/cloud/cloud-worktrees');
    const { CloudNotFoundError } = await import('@/lib/cloud/cloud-errors');
    let current;
    try {
      current = await getCloudWorktree(person.userId, worktreeId);
    } catch (error) {
      if (error instanceof CloudNotFoundError) return 'absent';
      throw error;
    }
    // One read gives its project and both revisions: the change below is
    // fenced on both, so a combine that moves it to another project since
    // refuses it (CAN-4158).
    // Ids compared canonically: a schedule keeps the casing it was saved
    // with, the worktree read answers the database's.
    if (current.workspaceId.toLowerCase() !== projectId.toLowerCase())
      return 'absent';
    if (current.lifecycle !== 'active') return 'removed';
    if (current.state === 'ARCHIVING') return 'pending';
    const fence = {
      expectedRevision: current.lifecycleRevision,
      expectedAggregateRevision: current.revision,
    };
    // Only a setup still being created is cancelled, which archives it with
    // no job, so it never waits on a sleeping sandbox; a restore never makes
    // one. A READY worktree (its generated root chat ready) is never
    // archived automatically, because nothing durable records whether
    // someone has used it since: the cleanup stays pending until it needs
    // attention, and its owner decides. One that is ARCHIVED or FAILED (as
    // its owner archived or restored it, or its setup failed) is left to its
    // owner: the cleanup ends with no change (CAN-5782).
    if (current.state === 'ARCHIVED' || current.state === 'FAILED')
      return 'removed';
    if (current.state !== 'CREATING') return 'pending';
    let after;
    try {
      after = (
        await setCloudWorktreeLifecycle(person.userId, worktreeId, {
          state: 'archived',
          ...fence,
          cancelProvisioning: true,
        })
      ).worktree;
    } catch {
      return 'pending';
    }
    return after?.lifecycle === 'active' ? 'pending' : 'removed';
  },
};

/**
 * Cancels a recorded cloud run its schedule's firing gave up on, unless it
 * was admitted (CAN-6914): one nothing admitted, or still waiting in the
 * queue, would never run and would hold the schedule's later slots.
 */
export async function abandonUnadmittedCloudRun(
  executionId: string,
): Promise<'cancelled' | 'kept'> {
  const { abandonUnadmittedWebCoreRun } = await import('./run-records');
  // One transaction: it leaves the queue and is cancelled, or neither.
  return abandonUnadmittedWebCoreRun({
    operationId: executionId,
    cancellation: {
      requestedAt: new Date().toISOString(),
      requestedBy: 'cloud-schedules',
      reason: "Its schedule couldn't admit it.",
    },
  });
}

/** The run service's own read: a schedule's snapshot reads as its run's will. */
const definitions = withWorkflowSnapshots(
  createCloudRunDefinitionGet(PRISMA_CLOUD_RUN_DEFINITION_SOURCES),
  PRISMA_CLOUD_RUN_WORKFLOW_SNAPSHOTS,
);

const composed = new Map<string, CloudSchedules>();

/** The cloud schedules over the database and the cloud run service. */
export function webCoreCloudSchedules(workerId: string): CloudSchedules {
  let schedules = composed.get(workerId);
  if (schedules !== undefined) return schedules;
  schedules = createCloudSchedules({
    store: PRISMA_CLOUD_SCHEDULE_STORE,
    async enabled(userId) {
      const session = await sessionFor(userId, `enabled:${userId}`);
      return session !== null && (await cloudPipelineRunsEnabled(session));
    },
    session: sessionFor,
    async operationOwner(userId, runOwner) {
      const context = runOwnerContext(runOwner);
      if (context === null) return null;
      const session = await sessionFor(userId, `owner:${userId}`);
      return session === null
        ? null
        : operationOwnerOf(context, cloudRunAccountOf(session));
    },
    destinations: DESTINATIONS,
    async workflowFacts(session, { definitionId, owner }) {
      // A project workflow is read only from the run's checkout.
      if (definitionId.startsWith(PROJECT_DEFINITION_PREFIX)) return null;
      const read = await definitions(
        { definitionId, scope: {}, owner },
        { account: cloudRunAccountOf(session), brandId: session.brandId },
      );
      return cloudScheduleWorkflowFactsOf(read.definition.document);
    },
    abandonRun: abandonUnadmittedCloudRun,
    async start(session, request) {
      // Loaded lazily: the run service reads the rollout flag's module.
      const { webCoreCloudRunService } = await import('./cloud-run-service');
      const started = await webCoreCloudRunService.start(session, request);
      return started.operation.record.operationId;
    },
    leaseOwner: `cloud-schedules:${workerId}`,
    now: () => new Date(),
    log: (event, data) => log.warn(event, data),
  });
  composed.set(workerId, schedules);
  return schedules;
}
