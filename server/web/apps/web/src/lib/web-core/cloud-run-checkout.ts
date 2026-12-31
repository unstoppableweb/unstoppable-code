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

export const CLOUD_RUN_WORKTREE_PREPARING_RETRY_MS = 10_000;

export interface CloudRunCheckoutWorktree {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly state: 'ready' | 'preparing';
  readonly activeAt: Date;
}

export interface CloudRunCheckoutSource {
  branchHead(
    userId: number,
    repository: { readonly owner: string; readonly name: string },
    branch: string,
  ): Promise<string | null>;
  projects(
    userId: number,
    owner: string,
    repository: { readonly owner: string; readonly name: string },
  ): Promise<readonly string[]>;
  worktrees(
    userId: number,
    projectIds: readonly string[],
    branch: string,
  ): Promise<readonly CloudRunCheckoutWorktree[]>;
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
      throw refused(
        `The cloud worktree for ${checkout.branch} couldn't be set up. Run again to try once more.`,
        'worktree_failed',
      );
    throw cloudRunWorktreePreparing(checkout.branch);
  };
}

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

export const webCoreCloudRunCheckouts: { resolve: CloudRunCheckoutResolver } = {
  resolve: cloudRunCheckoutResolver(PRISMA_CLOUD_RUN_CHECKOUT_SOURCE),
};
