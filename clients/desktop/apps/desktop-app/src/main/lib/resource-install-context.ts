import { classifyResourceOwner } from '@canopy/execution-engine/lib/resource-context';
import type { InstallReceipt } from '@canopy/execution-engine/lib/resource-context-policy';
import { decideResourceContext } from '@canopy/execution-engine/lib/resource-context-policy';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { readCanopyCloudAccountWithStatus } from './canopy-cloud-account-store';
import { createResourceInstallReceiptsStore } from './resource-install-receipts';
import {
  assertResourceAccountSnapshot,
  assertResourceContext,
  assertResourceContextForContext,
  resourceAccountSnapshot,
  resourceContextEnabled,
} from './resource-context';

type Family = 'automations' | 'collections' | 'pipelines' | 'skills';
interface Detail {
  id: string;
  owner?: unknown;
  shareScope?: 'private' | 'team' | 'organization';
  contentHash: string;
}
async function accountId(): Promise<string | undefined> {
  const account = await readCanopyCloudAccountWithStatus();
  return account.status === 'ok' ? account.entry?.account?.id : undefined;
}

export type InstalledResourceOrigin = 'local' | 'personal' | 'excluded';
export type InstalledResourceBinding = 'local' | 'installed';

export async function classifyInstalledResourceBinding(
  family: Family,
  localId: string,
): Promise<InstalledResourceBinding> {
  if (!resourceContextEnabled()) return 'local';
  const id = await accountId();
  const binding = await createResourceInstallReceiptsStore(
    id ?? 'signed-out',
  ).findLocal(family, localId);
  return binding ? 'installed' : 'local';
}

/** Classify a local resource for the context-independent Personal sync view. */
export async function classifyInstalledResourceOrigin(
  family: Family,
  localId: string,
): Promise<InstalledResourceOrigin> {
  const account = await readCanopyCloudAccountWithStatus();
  if (account.status !== 'ok') {
    throw new Error('Could not read the account for resource classification.');
  }
  const id = account.entry?.account?.id;
  const binding = await createResourceInstallReceiptsStore(
    id ?? 'signed-out',
  ).findLocal(family, localId);
  if (!binding) return 'local';
  const publicCollection =
    binding.receipt.sourceKind === 'public-share' && family === 'collections';
  if (!publicCollection && (!id || binding.accountId !== id)) return 'excluded';
  const decision = decideResourceContext(
    {
      resource: { owner: { type: 'system' }, provenance: binding.receipt },
      invocation: {
        mode: 'background',
        context: PERSONAL_WORKSPACE_CONTEXT,
      },
    },
    {
      personalOrganizationId: account.entry?.personalOrganizationId ?? null,
    },
  );
  return decision.allow ? 'personal' : 'excluded';
}

/**
 * Receipts are provenance, never grants. Reauthorize the original remote id.
 * A trusted caller `context` (an agent's project owner) replaces the selected
 * sidebar context; without it the foreground selection is used.
 */
export async function assertInstalledResourceContext(
  family: Family,
  localId: string,
  fetch: (id: string) => Promise<Detail>,
  context?: WorkspaceContext,
  /** Throws to stop before the hosted read (CAN-4170 PR 4d). */
  checkpoint?: () => void,
  /** Aborts the public read, also before it is sent; `fetch` carries its own. */
  signal?: AbortSignal,
): Promise<InstalledResourceBinding> {
  if (!resourceContextEnabled()) return 'local';
  const assertContext = (
    resource: Parameters<typeof assertResourceContext>[0],
  ): Promise<void> =>
    context === undefined
      ? assertResourceContext(resource)
      : assertResourceContextForContext(resource, context);
  const id = await accountId();
  const binding = await createResourceInstallReceiptsStore(
    id ?? 'signed-out',
  ).findLocal(family, localId);
  if (!binding) {
    await assertContext({
      owner: { type: 'user', id: 'local', name: null },
    });
    return 'local';
  }
  // A Public share is readable by anyone, so its install is not tied to the
  // account, if any, that was signed in when it was made.
  const publicCollection =
    binding.receipt.sourceKind === 'public-share' && family === 'collections';
  if (!publicCollection && (!id || binding.accountId !== id)) {
    await assertContext({ owner: undefined });
    throw new Error('Resource unavailable (access-removed)');
  }
  let detail: Detail;
  if (publicCollection) {
    const { getPublicCollectionShareSnapshot } =
      await import('../canopy-cloud/public-share-client');
    checkpoint?.();
    const snapshot = await getPublicCollectionShareSnapshot(
      binding.receipt.remoteId,
      signal,
    );
    detail = {
      id: snapshot.externalId,
      contentHash: snapshot.contentHash,
      owner: { shareScope: 'private' },
      shareScope: 'private',
    };
  } else {
    checkpoint?.();
    detail = await fetch(binding.receipt.remoteId);
  }
  await assertContext({
    owner: detail.owner,
    provenance: binding.receipt,
  });
  return 'installed';
}

/**
 * Local collection management reads retain already-installed content after a
 * share is revoked. This authorizes only its original account/context lane;
 * execution, republishing and new imports still require live authorization.
 */
export async function assertLocalCollectionManagementContext(
  localId: string,
  context?: WorkspaceContext,
): Promise<InstalledResourceBinding> {
  if (!resourceContextEnabled()) return 'local';
  const assertContext = (
    resource: Parameters<typeof assertResourceContext>[0],
  ): Promise<void> =>
    context === undefined
      ? assertResourceContext(resource)
      : assertResourceContextForContext(resource, context);
  const id = await accountId();
  const binding = await createResourceInstallReceiptsStore(
    id ?? 'signed-out',
  ).findLocal('collections', localId);
  if (!binding) {
    await assertContext({
      owner: { type: 'user', id: 'local', name: null },
    });
    return 'local';
  }
  const publicShare = binding.receipt.sourceKind === 'public-share';
  if (!publicShare && (!id || binding.accountId !== id))
    throw new Error('Resource unavailable (access-removed)');
  const receiptContext = binding.receipt.ownerContext;
  await assertContext({
    owner:
      receiptContext.kind === 'organization'
        ? {
            type: 'organization',
            id: receiptContext.organizationId,
            name: null,
          }
        : { type: 'user', id: id ?? 'local', name: null },
    provenance: binding.receipt,
  });
  return 'installed';
}

/**
 * CAN-6065: binds `toLocalId` to the install receipt of `fromLocalId`, when
 * a local copy takes over that install, so it keeps the provenance its
 * context checks read. Receipts stay provenance, never grants; nothing to
 * bind is a no-op.
 */
export async function bindResourceInstallLocalId(
  family: Family,
  fromLocalId: string,
  toLocalId: string,
): Promise<void> {
  if (!resourceContextEnabled()) return;
  const id = await accountId();
  const binding = await createResourceInstallReceiptsStore(
    id ?? 'signed-out',
  ).findLocal(family, fromLocalId);
  if (!binding) return;
  await createResourceInstallReceiptsStore(binding.accountId).record({
    ...binding.receipt,
    localResourceIds: [toLocalId],
  });
}

export async function recordResourceInstall(
  family: Family,
  detail: Detail,
  localResourceIds: string[],
  sourceKind?: 'public-share',
  context?: WorkspaceContext,
  validateRequest?: () => Promise<void>,
  publication?: { revision: string; localId: string; accountId: string | null },
): Promise<void> {
  if (!resourceContextEnabled()) {
    if (publication) throw new Error('Collection receipt unavailable');
    return;
  }
  const accountSnapshot = await resourceAccountSnapshot();
  const validateScope = (): Promise<void> =>
    context === undefined
      ? assertResourceContext({ owner: detail.owner })
      : assertResourceContextForContext({ owner: detail.owner }, context);
  const validateCurrent = async (): Promise<void> => {
    await assertResourceAccountSnapshot(accountSnapshot);
    await validateScope();
    await validateRequest?.();
  };
  await validateScope();
  const id = await accountId();
  await assertResourceAccountSnapshot(accountSnapshot);
  // Only a Public share may be recorded with no account signed in.
  if (publication && (id ?? null) !== publication.accountId)
    throw new Error('Resource unavailable (access-removed)');
  if (!id && sourceKind !== 'public-share')
    throw new Error('Resource unavailable (access-removed)');
  const owner = classifyResourceOwner(detail.owner, { strict: true });
  if (owner === 'unknown')
    throw new Error('Resource unavailable (unknown-provenance)');
  const receipt: InstallReceipt = {
    family,
    remoteId: detail.id,
    ...(sourceKind ? { sourceKind } : {}),
    localResourceIds,
    shareScope: detail.shareScope ?? 'private',
    ownerContext:
      typeof owner === 'object'
        ? { kind: 'organization', organizationId: owner.organizationId }
        : { kind: 'personal' },
    hash: detail.contentHash,
    authorizedAt: new Date().toISOString(),
  };
  await createResourceInstallReceiptsStore(id ?? 'signed-out').record(
    receipt,
    validateCurrent,
    publication && {
      revision: publication.revision,
      localId: publication.localId,
    },
  );
}

export async function assertInstalledResourceShare(
  family: Family,
  localId: string,
  destination:
    | { kind: 'personal' }
    | { kind: 'organization'; organizationId: string },
  fetch: (id: string) => Promise<Detail>,
): Promise<void> {
  if (!resourceContextEnabled()) return;
  await assertInstalledResourceContext(family, localId, fetch);
  const id = await accountId();
  const binding = await createResourceInstallReceiptsStore(
    id ?? 'signed-out',
  ).findLocal(family, localId);
  if (!binding || binding.receipt.ownerContext.kind !== 'organization') return;
  const detail = await fetch(binding.receipt.remoteId);
  await assertResourceContext(
    { owner: detail.owner, provenance: binding.receipt },
    { workspaceOwner: destination },
  );
}
