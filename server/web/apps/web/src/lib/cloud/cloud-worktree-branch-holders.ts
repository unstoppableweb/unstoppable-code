import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';

type BranchHolderReadClient = Pick<
  Prisma.TransactionClient,
  'cloudWorktreeRepository'
>;

async function listCloudWorktreeBranchHoldersWithClient(
  client: BranchHolderReadClient,
  input: {
    readonly workspaceId: number;
    readonly repositoryExternalId: string;
    readonly branchName?: string;
  },
): Promise<ReadonlyMap<string, string>> {
  const rows = await client.cloudWorktreeRepository.findMany({
    where: {
      cloudWorkspaceRepository: {
        cloudWorkspaceId: input.workspaceId,
        externalId: input.repositoryExternalId,
      },
      ...(input.branchName === undefined
        ? {}
        : { branchName: input.branchName }),
      cloudWorktree: {
        cloudWorkspaceId: input.workspaceId,
        archivedAt: null,
        purgedAt: null,
        state: { not: 'ARCHIVED' },
      },
    },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      branchName: true,
      cloudWorktree: { select: { externalId: true } },
    },
  });

  const orderedRows = [...rows].sort((left, right) => left.id - right.id);
  const holders = new Map<string, string>();
  for (const row of orderedRows) {
    if (!holders.has(row.branchName)) {
      holders.set(row.branchName, row.cloudWorktree.externalId);
    }
  }
  return holders;
}

/** Branches held by the oldest live worktree checkout in the root repository. */
export async function listCloudWorktreeBranchHolders(input: {
  workspaceId: number;
  repositoryExternalId: string;
}): Promise<ReadonlyMap<string, string>> {
  return listCloudWorktreeBranchHoldersWithClient(prisma, input);
}

/**
 * The same live checkout map read through the caller's transaction while it
 * holds the project lock. The lock serializes a create against every other
 * create in the project; archived and purged rows no longer reserve their
 * branch, while pending and failed rows still do.
 */
export async function listCloudWorktreeBranchHoldersLocked(
  tx: Prisma.TransactionClient,
  input: {
    readonly workspaceId: number;
    readonly repositoryExternalId: string;
    readonly branchName?: string;
  },
): Promise<ReadonlyMap<string, string>> {
  return listCloudWorktreeBranchHoldersWithClient(tx, input);
}
