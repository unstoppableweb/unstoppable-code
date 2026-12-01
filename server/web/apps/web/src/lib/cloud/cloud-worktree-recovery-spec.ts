// ---------------------------------------------------------------------------
// What a worktree rebuild is cut from (Task 5b). Server-only.
//
// A worktree never combined rebuilds from its immutable provisioning spec,
// as before. A worktree a combine moved has an effective spec
// (`cloud-worktree-effective-spec.ts`), the receipt of its retained layout,
// and rebuilds from that: the destination's own frozen template (named by
// the spec's composition hash, which must still be the worktree's project's),
// each mount at the path it kept, through Core's per-mount path override
// (`subdirectoryName`). Nothing reads the destination's canonical layout or
// its current defaults, and the provisioning spec stays history.
//
// Fails closed: an effective spec that does not parse, or names a project,
// composition or repository the worktree no longer has, is never replaced by
// the provisioning spec.
// ---------------------------------------------------------------------------

import type { Prisma } from '../../../generated/client';
import { parseCloudWorktreeEffectiveSpec } from './cloud-worktree-effective-spec';
import { CloudWorktreeError } from './cloud-worktree-errors';
import {
  buildCloudWorktreeSpec,
  parseCloudWorktreeSpec,
  type CloudWorktreeProvisioningSpecV1,
} from './cloud-worktree-spec';

export interface CloudWorktreeRecoverySpec {
  /** The spec the candidate is cut from. */
  readonly spec: CloudWorktreeProvisioningSpecV1;
  /**
   * A moved worktree's retained checkout path per template project of
   * `spec` (Core's `subdirectoryName` override); null when the template's
   * own paths are the worktree's.
   */
  readonly mountPaths: Readonly<Record<string, string>> | null;
}

type RecoverySpecClient = Pick<
  Prisma.TransactionClient,
  'cloudWorktree' | 'cloudWorkspace' | 'cloudWorkspaceRepository'
>;

/** Null when the worktree is gone. Throws for an unreadable spec. */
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
    // The destination the spec was published for is not this project's
    // frozen template any more: never rebuild from something else.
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
