import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import { prisma } from '@/lib/prisma';
import {
  workspaceMigrationProofSchema,
  type WorkspaceMigrationProof,
} from './core-wire';

function sameProof(
  actual: WorkspaceMigrationProof | undefined,
  expected: WorkspaceMigrationProof,
): boolean {
  return (
    actual !== undefined &&
    Object.entries(expected).every(
      ([key, value]) => Reflect.get(actual, key) === value,
    )
  );
}

/** Operator-only selected-workspace cutover. It never moves or deletes files,
 * provider resources, snapshots or usage history. Core migration must finish
 * first; both live proofs are verified under the account before the local CAS.
 */
export async function cutoverWorkspaceSandbox(
  receipt: unknown,
  options: { apply?: boolean; maintenanceConfirmed?: boolean } = {},
): Promise<{
  applied: boolean;
  alreadyApplied: boolean;
  proof: WorkspaceMigrationProof;
}> {
  const proof = workspaceMigrationProofSchema.parse(receipt);
  if (proof.oldWorkspaceSandboxId === proof.canonicalWorkspaceSandboxId)
    throw new Error('Migration requires distinct sandbox IDs');
  if (options.apply && !options.maintenanceConfirmed)
    throw new Error('Apply requires confirmed cloud maintenance');
  const workspace = await prisma.cloudWorkspace.findUnique({
    where: { externalId: proof.workspaceExternalId },
    include: { account: true },
  });
  if (
    !workspace ||
    workspace.account.externalId !== proof.cloudAccountExternalId ||
    workspace.account.coreContextAccountId !== proof.contextAccountExternalId
  )
    throw new Error('Workspace account does not match migration proof');
  if (
    workspace.coreSandboxId !== proof.oldWorkspaceSandboxId &&
    workspace.coreSandboxId !== proof.canonicalWorkspaceSandboxId
  )
    throw new Error('Workspace binding changed');
  const facade = getCoreFacade();
  const [oldSandbox, canonical] = await Promise.all([
    facade.getSandbox(
      proof.contextAccountExternalId,
      proof.oldWorkspaceSandboxId,
    ),
    facade.getSandbox(
      proof.contextAccountExternalId,
      proof.canonicalWorkspaceSandboxId,
    ),
  ]);
  if (
    !sameProof(oldSandbox.workspaceMigration, proof) ||
    !sameProof(canonical.workspaceMigration, proof) ||
    oldSandbox.externalId !== proof.oldWorkspaceSandboxId ||
    canonical.externalId !== proof.canonicalWorkspaceSandboxId ||
    oldSandbox.workspaceMigratedTo !== proof.canonicalWorkspaceSandboxId ||
    canonical.workspaceRuntime !== 'SHARED_AGENT'
  )
    throw new Error('Live Core migration proof does not match receipt');
  const alreadyApplied =
    workspace.coreSandboxId === proof.canonicalWorkspaceSandboxId;
  if (!options.apply || alreadyApplied)
    return { applied: false, alreadyApplied, proof };
  if (oldSandbox.status !== 'STOPPED' || canonical.status !== 'STOPPED')
    throw new Error('Cloud maintenance requires both sandboxes stopped');
  const updated = await prisma.cloudWorkspace.updateMany({
    where: {
      id: workspace.id,
      accountId: workspace.accountId,
      coreSandboxId: proof.oldWorkspaceSandboxId,
      account: {
        externalId: proof.cloudAccountExternalId,
        coreContextAccountId: proof.contextAccountExternalId,
      },
    },
    data: { coreSandboxId: proof.canonicalWorkspaceSandboxId },
  });
  if (updated.count !== 1)
    throw new Error('Workspace binding changed during cutover');
  return { applied: true, alreadyApplied: false, proof };
}
