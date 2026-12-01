// ---------------------------------------------------------------------------
// The production cloud hooks (CAN-6882, plan CP-48): the Prisma store, the
// worktree's project configuration read from GitHub at its recorded head,
// the project's person's session, and the cloud run service's start.
// ---------------------------------------------------------------------------

import 'server-only';
import { getDefaultBrand } from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import type { WebCoreSession } from './connections';
import { cloudPipelineRunsEnabled } from './cloud-pipeline-flag';
import { readCloudHookActions } from './cloud-hook-config';
import {
  acceptCloudHookEvents,
  PRISMA_CLOUD_HOOK_STORE,
} from './cloud-hook-store';
import { createCloudHooks, type CloudHooks } from './cloud-hooks';
import { PRISMA_CLOUD_RUN_PROJECT_FILE_SOURCE } from './cloud-run-project-definitions';
import {
  createCloudPullRequestHookObserver,
  type CloudPullRequestHookObserver,
  type CloudPullRequestHookStateStore,
} from './cloud-pull-request-hooks';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';

const log = loggerFor('cloud-hooks');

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
  const { cloudHookWebCoreSession } = await import('./in-process');
  return cloudHookWebCoreSession({
    firingId,
    user,
    brandId: getDefaultBrand().id,
  });
}

let composed: CloudHooks | undefined;

/** The cloud hooks over the database, GitHub and the cloud run service. */
export function webCoreCloudHooks(): CloudHooks {
  composed ??= createCloudHooks({
    store: PRISMA_CLOUD_HOOK_STORE,
    async enabled(worktree) {
      const session = await sessionFor(
        worktree.userId,
        `enabled:${worktree.worktreeId}`,
      );
      return session !== null && (await cloudPipelineRunsEnabled(session));
    },
    actions: (worktree, triggerName) =>
      readCloudHookActions(
        PRISMA_CLOUD_RUN_PROJECT_FILE_SOURCE,
        worktree,
        triggerName,
      ),
    session: (firing) => sessionFor(firing.userId, firing.id),
    async start(session, request) {
      // Loaded lazily: the run service reads the rollout flag's module.
      const { webCoreCloudRunService } = await import('./cloud-run-service');
      const started = await webCoreCloudRunService.start(session, request);
      return started.operation.record.operationId;
    },
    now: () => new Date(),
    log: (event, data) => log.warn(event, data),
  });
  return composed;
}

/** A worktree repository's pull request hook state, in its own column. */
const PRISMA_CLOUD_PULL_REQUEST_HOOK_STATE: CloudPullRequestHookStateStore = {
  async read(repositoryExternalId) {
    const row = await prisma.cloudWorktreeRepository.findUnique({
      where: { externalId: repositoryExternalId },
      select: { pullRequestHookState: true },
    });
    return row?.pullRequestHookState ?? null;
  },
  async commit(repositoryExternalId, { state, expected, events, signal }) {
    // Compare-and-set on the value read, with the events it names: an
    // overlapping look's commit wins, and this one accepts nothing.
    const before = expected === null ? null : JSON.stringify(expected);
    return prisma.$transaction(async (tx) => {
      // Past the sweep's deadline (a wait for a connection or the row's
      // lock included), the throw rolls everything back.
      signal?.throwIfAborted();
      const count = await tx.$executeRaw(Prisma.sql`
        UPDATE "cloud_worktree_repositories"
           SET "pull_request_hook_state" = ${JSON.stringify(state)}::jsonb,
               "updated_at" = now()
         WHERE "external_id" = ${repositoryExternalId}::uuid
           AND "pull_request_hook_state" IS NOT DISTINCT FROM ${before}::jsonb
      `);
      if (count === 0) return false;
      signal?.throwIfAborted();
      await acceptCloudHookEvents(tx, events, new Date());
      signal?.throwIfAborted();
      return true;
    });
  },
};

let pullRequestHooks: CloudPullRequestHookObserver | undefined;

/**
 * The PR sweep's hooks (CAN-6882): what each look at a cloud worktree's pull
 * request changed is accepted as hook events, which the worker fires. A
 * failure is logged and never fails the sweep's refresh; the state it kept
 * makes the next look try again.
 */
export function webCoreCloudPullRequestHooks(): CloudPullRequestHookObserver {
  if (pullRequestHooks !== undefined) return pullRequestHooks;
  // The events are accepted with the state; the worker fires them, never
  // inside the sweep's deadline.
  const hooks = createCloudPullRequestHookObserver({
    store: PRISMA_CLOUD_PULL_REQUEST_HOOK_STATE,
  });
  const failed = (
    event: string,
    data: Record<string, unknown>,
    error: unknown,
  ) =>
    log.warn(event, {
      ...data,
      error: error instanceof Error ? error.message : String(error),
    });
  pullRequestHooks = {
    async checkpoint(repositoryExternalId) {
      try {
        return await hooks.checkpoint(repositoryExternalId);
      } catch (error) {
        failed(
          'cloud_hook.pull_request_checkpoint_failed',
          { repositoryId: repositoryExternalId },
          error,
        );
        return null;
      }
    },
    async observe(look) {
      try {
        return await hooks.observe(look);
      } catch (error) {
        failed(
          'cloud_hook.pull_request_look_failed',
          { worktreeId: look.worktreeExternalId },
          error,
        );
        return false;
      }
    },
  };
  return pullRequestHooks;
}
