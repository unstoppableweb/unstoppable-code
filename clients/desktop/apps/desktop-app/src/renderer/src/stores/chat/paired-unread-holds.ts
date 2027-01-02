import { parseAuthorityQualifiedId } from '@canopy/protocol/authority-qualified-id';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import {
  isPairedSessionOver,
  usePairedComputerConnectionStore,
} from './paired-computer/connection-store';

export const pendingPairedUnread = new Map<
  string,
  {
    readonly projectId: string;
    readonly commit?: number;
    readonly lost?: true;
    readonly resyncing?: true;
    readonly awaitsAccount?: { readonly worktreeId: string };
  }
>();

const deviceOf = (projectId: string): string | undefined => {
  const authority = parseAuthorityQualifiedId(projectId)?.authority;
  return authority?.kind === 'paired-computer' ? authority.deviceId : undefined;
};

export function notePairedUnreadReconnect(deviceId: string): void {
  for (const [key, pending] of pendingPairedUnread)
    if (pending.lost === true && deviceOf(pending.projectId) === deviceId)
      pendingPairedUnread.set(key, { ...pending, resyncing: true });
}

export function takePairedUnreadAwaitingAccount(): {
  readonly projectId: string;
  readonly worktreeId: string;
}[] {
  const scopes = new Map<string, { projectId: string; worktreeId: string }>();
  for (const [key, pending] of pendingPairedUnread) {
    if (pending.awaitsAccount === undefined) continue;
    const { projectId } = pending;
    const { worktreeId } = pending.awaitsAccount;
    scopes.set(`${projectId}/${worktreeId}`, { projectId, worktreeId });
    pendingPairedUnread.set(key, { projectId, resyncing: true });
  }
  return Array.from(scopes.values());
}

usePairedComputerConnectionStore.subscribe(({ byDevice }) => {
  for (const [key, pending] of Array.from(pendingPairedUnread)) {
    const deviceId = deviceOf(pending.projectId);
    const entry = deviceId === undefined ? undefined : byDevice[deviceId];
    if (entry === undefined || isPairedSessionOver(entry.state))
      pendingPairedUnread.delete(key);
  }
});

registerPairedTeardown('paired Mark as unread holds', (drops) => {
  for (const [key, pending] of Array.from(pendingPairedUnread))
    if (drops(pending.projectId)) pendingPairedUnread.delete(key);
});
