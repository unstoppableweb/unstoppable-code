import { isSameWorkspaceContext } from '@canopy/protocol/workspace-context';
import type { CollectionReceiptRequest } from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { recordResourceInstall } from '../lib/resource-install-context';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import {
  createResourceInstallReceiptsStore,
  settleCollectionReceipt,
} from '../lib/resource-install-receipts';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import {
  assertResourceContextSnapshot,
  resourceContextEnabled,
  resourceContextSnapshot,
} from '../lib/resource-context';

const bridges = new WeakMap<ElectronDaemonClient, Promise<void>>();

async function handle(
  request: CollectionReceiptRequest,
  signal: AbortSignal,
  reservations: Map<string, () => Promise<void>>,
): Promise<void> {
  const { revision, skill } = request;
  if (skill && request.binding) throw new Error('Ambiguous receipt request');
  if (skill?.phase === 'publish') {
    const validate = reservations.get(revision);
    if (!validate) throw new Error('Unknown skill reservation');
    return settleCollectionReceipt(revision, undefined, 'publish', async () => {
      await validate();
      if (Date.now() >= request.deadlineAtMs)
        throw new Error('Skill receipt expired');
    });
  }
  const binding = skill?.phase === 'bind' ? skill.origin : request.binding;
  if (!binding) {
    reservations.delete(revision);
    return settleCollectionReceipt(
      revision,
      undefined,
      skill?.phase === 'rollback' ? 'rollback' : 'settle',
    );
  }
  const snapshot = await resourceContextSnapshot();
  const validate = async (): Promise<void> => {
    await assertResourceContextSnapshot(snapshot);
    if (
      !resourceContextEnabled() ||
      !isSameWorkspaceContext(
        getWorkspaceContextService().getState().context,
        binding.context,
      ) ||
      signal.aborted ||
      Date.now() >= request.deadlineAtMs
    )
      throw new Error('Collection receipt unavailable');
  };
  await validate();
  if ('folders' in binding) {
    const check = async (): Promise<void> => {
      const account = await readCanopyCloudAccountWithStatus();
      if (
        account.status !== 'ok' ||
        account.entry?.account?.id !== binding.accountId
      )
        throw new Error('Skill account changed');
      await validate();
    };
    const { folders, accountId } = binding;
    if (
      folders.filter((f) => f.role === 'primary').length !== 1 ||
      !folders.some((f) => f.role === 'primary' && f.hash === binding.hash) ||
      new Set(folders.map((f) => f.localId)).size !== folders.length
    )
      throw new Error('Invalid skill receipt folders');
    await createResourceInstallReceiptsStore(accountId).record(
      {
        remoteId: binding.remoteId,
        hash: binding.hash,
        shareScope: binding.shareScope,
        ownerContext: binding.ownerContext,
        sharedByName: binding.sharedByName,
        ownerName: binding.ownerName,
        teamName: binding.teamName,
        family: 'skills',
        authorizedAt: new Date().toISOString(),
        localResourceIds: folders.map((f) => f.localId),
        localContentHashes: Object.fromEntries(
          folders.map((f) => [f.localId, f.hash]),
        ),
        localResourceRoles: Object.fromEntries(
          folders.map((f) => [f.localId, f.role]),
        ),
      },
      check,
      { revision, skills: true },
    );
    await check();
    reservations.set(revision, check);
    return;
  }
  // Normalize only the already verified owner. Never re-fetch a different
  // revision, or take an identity or a local path from a renderer.
  const owner =
    binding.ownerContext.kind === 'organization'
      ? {
          type: 'organization',
          id: binding.ownerContext.organizationId,
          name: null,
        }
      : { shareScope: 'private' };
  if (
    binding.fromPublicShare &&
    (binding.ownerContext.kind !== 'personal' ||
      binding.shareScope !== 'private')
  )
    throw new Error('Invalid public Collection origin');
  await recordResourceInstall(
    'collections',
    {
      id: binding.remoteId,
      owner,
      contentHash: binding.hash,
      shareScope: binding.shareScope,
    },
    [binding.localId],
    binding.fromPublicShare ? 'public-share' : undefined,
    undefined,
    validate,
    { revision, localId: binding.localId, accountId: binding.accountId },
  );
  await validate();
}

async function open(
  client: ElectronDaemonClient,
  recover: () => void,
): Promise<void> {
  const stream = await client.openStream(
    'core.catalog.collection.receipt.requests',
    { cursor: null },
  );
  const controller = new AbortController();
  const close = (): void => {
    if (controller.signal.aborted) return;
    controller.abort();
    bridges.delete(client);
    client.signal.removeEventListener('abort', close);
    // Let a bind already queued in main finish before checking for recovery.
    void tail.then(recover, recover);
  };
  client.signal.addEventListener('abort', close, { once: true });
  // Serialize the durable bind with its settlement, including after a lost
  // acknowledgement. The daemon excludes a replacement until the old call drains.
  const reservations = new Map<string, () => Promise<void>>();
  let tail = settleCollectionReceipt();
  stream.onFrame((frame) => {
    if (frame.kind === 'end') {
      close();
      return;
    }
    const request = frame.item;
    tail = tail
      .then(async () => {
        const ok = await handle(request, controller.signal, reservations).then(
          () => true,
          () => false,
        );
        if (controller.signal.aborted) return;
        await client.instruction(
          'core.catalog.collection.receipt.respond',
          {
            requestId: request.requestId,
            revision: request.revision,
            ok,
            _meta: { deadlineAt: new Date(request.deadlineAtMs).toISOString() },
          },
          { signal: controller.signal },
        );
      })
      .catch(() => undefined);
  });
  try {
    await tail;
    if (client.signal.aborted || controller.signal.aborted)
      throw new Error('Collection receipt unavailable');
  } catch (error) {
    close();
    stream.close();
    throw error;
  }
}

export function ensureCollectionReceiptResponder(
  client: ElectronDaemonClient,
  recover: () => void,
): Promise<void> {
  const active = bridges.get(client);
  if (active) return active;
  const opening = open(client, recover).catch((error: unknown) => {
    bridges.delete(client);
    throw error;
  });
  bridges.set(client, opening);
  return opening;
}
