import { parseAuthorityQualifiedId } from '@canopy/protocol/authority-qualified-id';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import {
  isPairedSessionOver,
  usePairedComputerConnectionStore,
} from './paired-computer/connection-store';

/**
 * Paired Mark as unread whose commit hasn't arrived here (CAN-8515): until
 * it does, Mark as read would name a marker the commit then raises, so the
 * menu offers none. `commit` is unknown while the mark is out, and stays
 * unknown when the connection fails under it (CAN-8537): that computer may
 * have applied it, so the hold lasts until the reconnect's resync is in
 * (`resyncing`), or until the link drops.
 */
export const pendingPairedUnread = new Map<
  string,
  {
    readonly projectId: string;
    readonly commit?: number;
    readonly lost?: true;
    readonly resyncing?: true;
    /** Lost while the account check outlasted its wait: read on confirmation. */
    readonly awaitsAccount?: { readonly worktreeId: string };
  }
>();

const deviceOf = (projectId: string): string | undefined => {
  const authority = parseAuthorityQualifiedId(projectId)?.authority;
  return authority?.kind === 'paired-computer' ? authority.deviceId : undefined;
};

/** A paired computer reconnected: a mark its connection lost waits for the resync. */
export function notePairedUnreadReconnect(deviceId: string): void {
  for (const [key, pending] of pendingPairedUnread)
    if (pending.lost === true && deviceOf(pending.projectId) === deviceId)
      pendingPairedUnread.set(key, { ...pending, resyncing: true });
}

/**
 * The same account is confirmed: each mark that waited out the account check
 * waits for its chat's read, which the caller starts (CAN-8662).
 */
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

// The session is over (ended, unpaired, Remote Control or one window off):
// nothing that computer holds can arrive, and a new session reads it again.
// One that can still resume keeps it.
usePairedComputerConnectionStore.subscribe(({ byDevice }) => {
  for (const [key, pending] of Array.from(pendingPairedUnread)) {
    const deviceId = deviceOf(pending.projectId);
    const entry = deviceId === undefined ? undefined : byDevice[deviceId];
    if (entry === undefined || isPairedSessionOver(entry.state))
      pendingPairedUnread.delete(key);
  }
});

// It names a paired computer's chats: it goes with that computer's access.
registerPairedTeardown('paired Mark as unread holds', (drops) => {
  for (const [key, pending] of Array.from(pendingPairedUnread))
    if (drops(pending.projectId)) pendingPairedUnread.delete(key);
});
