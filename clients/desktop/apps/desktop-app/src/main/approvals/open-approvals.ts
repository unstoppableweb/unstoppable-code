import type { ApprovalRequestEvent } from '@canopy/desktop-shared/types';
import { selectApprovalPendingHost } from '../canopy-runtime/daemon-approval-pending-route';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { pairedTaskOpen } from '../remote-control/host/paired-chat-access';
import type { DaemonRequestCards } from './daemon-request-cards';
import {
  approvalsShownFromDaemon,
  pendingApprovalRequests,
  type DaemonApprovalAnswer,
} from './pending-approvals';

const DAEMON_LIST_WAIT_MS = 2_000;

type CardList = Pick<DaemonRequestCards, 'listed'>;

async function askDaemon(
  cards: CardList,
  forPairedDevice: boolean,
): Promise<DaemonApprovalAnswer | null> {
  try {
    const host = await selectApprovalPendingHost();
    if (host.kind !== 'daemon') return null;
    const shownWhenAsked = approvalsShownFromDaemon();
    const held = await cards.listed(host, () =>
      host.listEvery({ forPairedDevice }),
    );
    if (held === null) return null;
    return {
      shownWhenAsked,
      revisions: new Map(
        held.map(({ requestId, policyRevision }) => [
          requestId,
          policyRevision,
        ]),
      ),
    };
  } catch (error) {
    logMainProcessWarn('approval_list_from_daemon_failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return null;
  }
}

export async function listOpenApprovals(options: {
  readonly cards: CardList;
  readonly owners: () => readonly object[];
  readonly forPairedDevice: boolean;
  readonly waitMs?: number;
}): Promise<ApprovalRequestEvent[]> {
  const { cards, owners, forPairedDevice } = options;
  const limit = AbortSignal.timeout(options.waitMs ?? DAEMON_LIST_WAIT_MS);
  const late = new Promise<null>((resolve) => {
    limit.addEventListener('abort', () => resolve(null), { once: true });
  });
  const daemon = await Promise.race([askDaemon(cards, forPairedDevice), late]);
  const requests = pendingApprovalRequests(owners(), daemon);
  return forPairedDevice ? requests.filter(pairedTaskOpen) : requests;
}
