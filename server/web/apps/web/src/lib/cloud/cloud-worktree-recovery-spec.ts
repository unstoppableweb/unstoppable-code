import type { Prisma } from '../../../generated/client';
import { parseCloudWorktreeEffectiveSpec } from './cloud-worktree-effective-spec';
import { CloudWorktreeError } from './cloud-worktree-errors';
import {
  buildCloudWorktreeSpec,
  parseCloudWorktreeSpec,
  type CloudWorktreeProvisioningSpecV1,
} from './cloud-worktree-spec';

export interface CloudWorktreeRecoverySpec {
  readonly spec: CloudWorktreeProvisioningSpecV1;
  readonly mountPaths: Readonly<Record<string, string>> | null;
}

type RecoverySpecClient = Pick<
  Prisma.TransactionClient,
  'cloudWorktree' | 'cloudWorkspace' | 'cloudWorkspaceRepository'
>;

export async function readCloudWorktreeRecoverySpec(
  db: RecoverySpecClient,
  worktreeId: number,
): Promise<CloudWorktreeRecoverySpec | null> {
  const row = await db.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: {
      provisioningSpec: true,
      effectiveSpec: true,
      cloudWorkspaceId: true,
    },
  });
  if (row === null) return null;
  const original = parseCloudWorktreeSpec(row.provisioningSpec);
  if (original === null) {
    throw new Error('Cloud worktree provisioning spec is unreadable.');
  }
  if (row.effectiveSpec == null) return { spec: original, mountPaths: null };
  const effective = parseCloudWorktreeEffectiveSpec(row.effectiveSpec);
  if (effective === null) {
    throw new Error('Cloud worktree effective spec is unreadable.');
  }
  const workspace = await db.cloudWorkspace.findUnique({
    where: { id: row.cloudWorkspaceId },
  });
  if (
    workspace === null ||
    workspace.externalId !== effective.workspaceExternalId ||
    workspace.compositionHash !== effective.compositionHash ||
    workspace.coreSandboxTemplateId === null ||
    workspace.sandboxTemplateRevision !== 1
  ) {
    throw new CloudWorktreeError('cloud-worktree-template-not-ready');
  }
  const repositories = await db.cloudWorkspaceRepository.findMany({
    where: { cloudWorkspaceId: workspace.id },
  });
  const mountPaths: Record<string, string> = {};
  const mounts = effective.mounts.map((mount) => {
    const repository = repositories.find(
      (candidate) =>
        candidate.externalId === mount.workspaceRepositoryExternalId,
    );
    if (repository?.coreMountId == null) {
      throw new CloudWorktreeError('cloud-worktree-template-not-ready');
    }
    mountPaths[repository.coreMountId] = mount.mountPath;
    return {
      externalId: repository.externalId,
      coreMountId: repository.coreMountId,
      checkout: mount.checkout,
    };
  });
  return {
    spec: buildCloudWorktreeSpec({
      workspace: {
        externalId: workspace.externalId,
        coreSandboxTemplateId: workspace.coreSandboxTemplateId,
        sandboxTemplateRevision: workspace.sandboxTemplateRevision,
        manifestCommitSha: null,
        compositionHash: effective.compositionHash,
      },
      repositories: mounts,
      ports: effective.ports,
    }),
    mountPaths,
  };
}
