// ---------------------------------------------------------------------------
// A local worktree's run in the cloud (CAN-6869, plan CP-36).
//
// A start may name a pushed branch (`checkout`) instead of a cloud project
// and worktree. It resolves here, before the run service reads anything,
// into the place the run executes in:
//
// 1. The branch's head on GitHub, read with the caller's own token, must be
//    the head the caller pushed: a run never starts at a commit the caller
//    didn't see, and never at one GitHub doesn't hold.
// 2. The run owner's cloud worktree on that branch is reused: a ready one,
//    the most recently active first. One still being set up answers
//    `core.pipeline.worktreePreparing`, which the caller retries.
// 3. With none, one is created on the existing branch, in the run owner's
//    repository project for that repository, keyed by the start's own key,
//    so a retried start never creates a second one. It answers
//    `core.pipeline.worktreePreparing` too, until it is ready.
//
// Version 1 serves projects whose only repository is the branch's: a
// multi-repository project's worktree checks out every repository on the
// branch, which a local worktree of one repository can't name.
//
// The place goes on with the head pinned (`CloudRunPinnedHead`): a project
// workflow is read at that commit, and the run supervisor moves the
// worktree's checkout to it before the runner starts.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import {
  CLOUD_RUN_WORKTREE_PREPARING_CODE,
  CloudPipelineRunStartErrorSchema,
  type CanopyErrorPayload,
  type CloudPipelineRunCheckout,
} from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { refuse, WebCoreError } from '@/lib/web-core/operations';
import type { CloudRunPinnedHead, CloudRunPlace } from './cloud-run-location';

/** How long a caller waits before asking again for a preparing worktree. */
export const CLOUD_RUN_WORKTREE_PREPARING_RETRY_MS = 10_000;

/** A cloud worktree on the branch, as the resolver weighs it. */
export interface CloudRunCheckoutWorktree {
  readonly projectId: string;
  readonly worktreeId: string;
  /** READY and free to run; `preparing` while it is still being set up. */
  readonly state: 'ready' | 'preparing';
  /** Its last activity, else its creation: the most recent is reused. */
  readonly activeAt: Date;
}

/** What the resolver reads and does; Prisma, GitHub and the web core's create in production. */
export interface CloudRunCheckoutSource {
  /** The branch's head on GitHub, with the caller's token; null when it has none. */
  branchHead(
    userId: number,
    repository: { readonly owner: string; readonly name: string },
    branch: string,
  ): Promise<string | null>;
  /**
   * The run owner's live repository projects whose only repository is this
   * one, oldest first: `owner` is `personal` or `org:<uuid>`.
   */
  projects(
    userId: number,
    owner: string,
    repository: { readonly owner: string; readonly name: string },
  ): Promise<readonly string[]>;
  /** Live (not failed or archived) worktrees of these projects on the branch. */
  worktrees(
    userId: number,
    projectIds: readonly string[],
    branch: string,
  ): Promise<readonly CloudRunCheckoutWorktree[]>;
  /**
   * Creates a worktree on the existing branch under `key`; a resent key
   * answers the same create. Answers that worktree's state now, not the
   * create's stored receipt, so a setup that failed after the create was
   * accepted reads `failed`; a failed worktree is never reused.
   */
  create(
    session: Pick<WebCoreSession, 'principalId' | 'brandId' | 'user'>,
    projectId: string,
    branch: string,
    key: string,
  ): Promise<
    | { readonly state: 'ready'; readonly worktreeId: string }
    | { readonly state: 'preparing' | 'failed' }
  >;
}

/** A checkout start's place, with the head the run executes at. */
export interface CloudRunCheckoutPlace {
  readonly place: CloudRunPlace;
  readonly head: CloudRunPinnedHead;
}

export type CloudRunCheckoutResolver = (
  session: Pick<WebCoreSession, 'principalId' | 'brandId' | 'user'>,
  request: {
    readonly owner: string;
    readonly checkout: CloudPipelineRunCheckout;
    readonly idempotencyKey: string;
  },
) => Promise<CloudRunCheckoutPlace>;

const refused = (message: string, reason: string): WebCoreError =>
  refuse('failed_precondition', message, {
    code: 'core.pipeline.cloudRunRefused',
    details: { reason },
  });

/**
 * A worktree create's refusal as the start's own (CAN-6869): the start
 * declares `core.pipeline.*` codes only, and a client fails any other code
 * closed as an internal error, losing the reason. One the start declares
 * passes as it is; any other keeps its kind, message and retry under
 * `core.pipeline.cloudRunRefused`, naming the create's code.
 */
export function cloudRunCreateRefusal(
  payload: CanopyErrorPayload,
): WebCoreError {
  if (CloudPipelineRunStartErrorSchema.safeParse(payload).success)
    return new WebCoreError(payload);
  return new WebCoreError({
    ...payload,
    code: 'core.pipeline.cloudRunRefused',
    details: {
      reason: 'worktree_create_refused',
      ...(payload.code === undefined ? {} : { createCode: payload.code }),
      ...(payload.details === undefined ? {} : { create: payload.details }),
    },
  });
}

/** The refusal a caller answers by asking again after the delay. */
export function cloudRunWorktreePreparing(branch: string): WebCoreError {
  return refuse(
    'unavailable',
    `Setting up a cloud worktree for ${branch}. The run starts once it's ready.`,
    {
      code: CLOUD_RUN_WORKTREE_PREPARING_CODE,
      retry: {
        kind: 'same_request',
        delayMs: CLOUD_RUN_WORKTREE_PREPARING_RETRY_MS,
      },
    },
  );
}

/**
 * The worktree create's key for a start: one per caller and start key, so
 * every retry of one start asks for the same worktree.
 */
export function cloudRunCheckoutCreateKey(
  principalId: string,
  idempotencyKey: string,
): string {
  return `cloud-run-checkout:${createHash('sha256')
    .update(`${principalId}\n${idempotencyKey}`)
    .digest('hex')}`;
}

export function cloudRunCheckoutResolver(
  source: CloudRunCheckoutSource,
): CloudRunCheckoutResolver {
  return async (session, { owner, checkout, idempotencyKey }) => {
    const [repoOwner = '', repoName = ''] = checkout.repository.split('/');
    const repository = { owner: repoOwner, name: repoName };
    const userId = session.user.id;
    const remote = await source.branchHead(userId, repository, checkout.branch);
    if (remote === null)
      throw refused(
        `${checkout.branch} isn't on GitHub yet. Push it, then run again.`,
        'branch_not_pushed',
      );
    if (remote !== checkout.headSha)
      throw refused(
        `${checkout.branch} on GitHub is at another commit than this run's. Push or pull the branch, then run again.`,
        'head_not_pushed',
      );
    const projects = await source.projects(userId, owner, repository);
    const [home] = projects;
    if (home === undefined)
      throw refused(
        `No cloud project of this run's owner has ${checkout.repository} as its only repository. Add one, then run again.`,
        'no_cloud_project',
      );
    const worktrees = await source.worktrees(userId, projects, checkout.branch);
    const head: CloudRunPinnedHead = {
      branch: checkout.branch,
      headSha: checkout.headSha,
    };
    const ready = worktrees
      .filter((worktree) => worktree.state === 'ready')
      .sort((a, b) => b.activeAt.getTime() - a.activeAt.getTime())[0];
    if (ready !== undefined)
      return {
        place: { projectId: ready.projectId, worktreeId: ready.worktreeId },
        head,
      };
    if (worktrees.length > 0) throw cloudRunWorktreePreparing(checkout.branch);
    // None live on the branch: this start's own worktree, made once under
    // its key, read as it stands now.
    const created = await source.create(
      session,
      home,
      checkout.branch,
      cloudRunCheckoutCreateKey(session.principalId, idempotencyKey),
    );
    if (created.state === 'ready')
      return {
        place: { projectId: home, worktreeId: created.worktreeId },
        head,
      };
    if (created.state === 'failed')
      // Every retry of this start reads the same worktree's failure; a new
      // start makes a new attempt.
      throw refused(
        `The cloud worktree for ${checkout.branch} couldn't be set up. Run again to try once more.`,
        'worktree_failed',
      );
    throw cloudRunWorktreePreparing(checkout.branch);
  };
}

/** The production source: Prisma rows, GitHub as the caller, and `core.worktree.create`. */
export const PRISMA_CLOUD_RUN_CHECKOUT_SOURCE: CloudRunCheckoutSource = {
  async branchHead(userId, repository, branch) {
    const [{ openGitHubUserClient }, { getBranchHead }, { checkoutRefusal }] =
      await Promise.all([
        import('@/lib/github/user-client'),
        import('@/lib/github/user-pull-requests'),
        import('./cloud-run-location-source'),
      ]);
    try {
      const { client } = await openGitHubUserClient(userId);
      return await getBranchHead(client, {
        owner: repository.owner,
        repo: repository.name,
        branch,
      });
    } catch (error) {
      const mapped = checkoutRefusal(error);
      if (mapped instanceof WebCoreError) throw mapped;
      throw refuse(
        'unavailable',
        "Couldn't read the branch on GitHub. Try again in a moment.",
        { retry: { kind: 'same_request', delayMs: 5_000 } },
      );
    }
  },

  async projects(userId, owner, repository) {
    const { prisma } = await import('@/lib/prisma');
    const organization = owner.toLowerCase().startsWith('org:')
      ? owner.slice(4).toLowerCase()
      : null;
    const rows = await prisma.cloudWorkspace.findMany({
      where: {
        account: { userId },
        executionKind: 'REPOSITORY',
        archivedAt: null,
        purgedAt: null,
        ownerOrganization:
          organization === null ? null : { externalId: organization },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        externalId: true,
        repositories: {
          select: {
            provider: true,
            host: true,
            ownerLogin: true,
            repoName: true,
          },
        },
      },
    });
    return rows.flatMap((row) => {
      const [only, ...rest] = row.repositories;
      return only !== undefined &&
        rest.length === 0 &&
        only.provider === 'GITHUB' &&
        only.host.toLowerCase() === 'github.com' &&
        only.ownerLogin.toLowerCase() === repository.owner.toLowerCase() &&
        only.repoName.toLowerCase() === repository.name.toLowerCase()
        ? [row.externalId]
        : [];
    });
  },

  async worktrees(userId, projectIds, branch) {
    if (projectIds.length === 0) return [];
    const { prisma } = await import('@/lib/prisma');
    const rows = await prisma.cloudWorktree.findMany({
      where: {
        cloudWorkspace: {
          externalId: { in: [...projectIds] },
          account: { userId },
        },
        state: { in: ['CREATING', 'READY'] },
        archivedAt: null,
        purgedAt: null,
        repositories: { some: { branchName: branch } },
      },
      select: {
        externalId: true,
        state: true,
        activeCombineId: true,
        recoveryProgress: true,
        sandboxRecoveryNeededAt: true,
        lastActivityAt: true,
        createdAt: true,
        cloudWorkspace: { select: { externalId: true } },
      },
    });
    return rows.map((row) => ({
      projectId: row.cloudWorkspace.externalId,
      worktreeId: row.externalId,
      // As the location resolver reads a worktree that may run work now.
      state:
        row.state === 'READY' &&
        row.activeCombineId === null &&
        row.recoveryProgress === null &&
        row.sandboxRecoveryNeededAt === null
          ? 'ready'
          : 'preparing',
      activeAt: row.lastActivityAt ?? row.createdAt,
    }));
  },

  async create(session, projectId, branch, key) {
    const { createWebCoreWorktree } = await import('./workspace-lifecycle');
    let created;
    try {
      created = await createWebCoreWorktree(session, {
        workspaceId: projectId,
        existingBranch: branch,
        _meta: { idempotencyKey: key },
      });
    } catch (error) {
      if (error instanceof WebCoreError)
        throw cloudRunCreateRefusal(error.payload);
      throw error;
    }
    if (created.status === 'failed') return { state: 'failed' };
    if (created.worktreeId === undefined) return { state: 'preparing' };
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.cloudWorktree.findUnique({
      where: { externalId: created.worktreeId.toLowerCase() },
      select: {
        externalId: true,
        state: true,
        archivedAt: true,
        purgedAt: true,
        activeCombineId: true,
        recoveryProgress: true,
        sandboxRecoveryNeededAt: true,
      },
    });
    if (
      row === null ||
      row.purgedAt !== null ||
      row.archivedAt !== null ||
      (row.state !== 'CREATING' && row.state !== 'READY')
    )
      return { state: 'failed' };
    return row.state === 'READY' &&
      row.activeCombineId === null &&
      row.recoveryProgress === null &&
      row.sandboxRecoveryNeededAt === null
      ? { state: 'ready', worktreeId: row.externalId }
      : { state: 'preparing' };
  },
};

/** The wire start's resolver; an object so a golden can stand in for it. */
export const webCoreCloudRunCheckouts: { resolve: CloudRunCheckoutResolver } = {
  resolve: cloudRunCheckoutResolver(PRISMA_CLOUD_RUN_CHECKOUT_SOURCE),
};
