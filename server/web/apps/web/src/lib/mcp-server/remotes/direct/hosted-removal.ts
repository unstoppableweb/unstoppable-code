import 'server-only';
import type { HostedAdmissionUser } from '@/lib/device-relay/hosted-token';
import {
  getOrCreateHostedControllerIdentity,
  type HostedControllerIdentity,
} from './hosted-device';
import {
  completeHostedPairingRemoval,
  listHostedPairingLinks,
  requestHostedPairingRemoval,
} from './hosted-linkage';

export const HOSTED_REVOKE_TIMEOUT_MS = 15_000;

export interface HostedRootRevoker {
  revoke(input: {
    user: HostedAdmissionUser;
    root: HostedControllerIdentity;
    targetDeviceId: string;
    signal: AbortSignal;
  }): Promise<'revoked' | 'unreachable' | 'failed'>;
}

export type HostedRemovalResult =
  | { status: 'removed' }
  | { status: 'pending' }
  | { status: 'not_found' };

interface HostedRemovalDeps {
  revoker: HostedRootRevoker;
  closePooled(userId: number, targetDeviceId: string): void;
}

async function revokeWithTimeout(
  revoker: HostedRootRevoker,
  user: HostedAdmissionUser,
  targetDeviceId: string,
): Promise<boolean> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), HOSTED_REVOKE_TIMEOUT_MS);
  try {
    const root = await getOrCreateHostedControllerIdentity(user.id);
    return (
      (await revoker.revoke({
        user,
        root,
        targetDeviceId,
        signal: abort.signal,
      })) === 'revoked'
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function removeHostedComputer(
  user: HostedAdmissionUser,
  remoteId: string,
  deps: HostedRemovalDeps,
): Promise<HostedRemovalResult> {
  const relayDeviceId = await requestHostedPairingRemoval(user.id, remoteId);
  if (relayDeviceId === null) return { status: 'not_found' };
  deps.closePooled(user.id, relayDeviceId);
  if (!(await revokeWithTimeout(deps.revoker, user, relayDeviceId)))
    return { status: 'pending' };
  await completeHostedPairingRemoval(user.id, relayDeviceId);
  return { status: 'removed' };
}

const retrying = new Set<number>();

export async function retryPendingHostedRemovals(
  user: HostedAdmissionUser,
  deps: HostedRemovalDeps,
): Promise<void> {
  if (retrying.has(user.id)) return;
  retrying.add(user.id);
  try {
    const pending = (await listHostedPairingLinks(user.id)).filter(
      (link) => link.removalPending,
    );
    for (const link of pending) {
      deps.closePooled(user.id, link.relayDeviceId);
      if (await revokeWithTimeout(deps.revoker, user, link.relayDeviceId))
        await completeHostedPairingRemoval(user.id, link.relayDeviceId);
    }
  } finally {
    retrying.delete(user.id);
  }
}
