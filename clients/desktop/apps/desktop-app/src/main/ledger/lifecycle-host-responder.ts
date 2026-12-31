import { randomUUID } from 'node:crypto';
import {
  answerLedgerLifecycleRead,
  type LedgerLifecycleRead,
} from '@canopy/core-runtime/node/ledger/lifecycle-persistence';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import { readWorkEntriesFile } from '../lib/cowork-work-entries-file';
import { getWorkspaceWorktreeCreatedAt } from '../lib/workspace-persistence';
import { getLedgerPipelineAgentOwners } from './pipeline-agent-owners';
import {
  readLedgerChatArchived,
  readLedgerDelegateGeneration,
  withLedgerDelegateSweepAdmission,
} from './session-end-sweep-ports';
import { readLedgerFeedWorkNames } from './feed-work';
import {
  ledgerMirrorSupportsGlobalScopes,
  readLedgerWorkspaceOwner,
} from './sync-host';
import './host-ports';

/*
 * Main's answers to the daemon's Ledger lifecycle, sweep, sync and Feed
 * read-backs (CAN-9905 LG-3b1, LG-3b2, LG-4). Container persistence,
 * workspace ownership and the Feed's work names are read with main's own
 * readers (TRANSITIONAL, Ruling 16:18 Q3: until L6 moves those stores).
 * IDs, timestamps, counts, chat labels and display names only; never entry
 * or message text.
 *
 * Gap fix 2, the two-phase lease: on `admissionAcquire` main enters the real
 * admission fence (a delegate's sweep, or a pipeline execution) and holds it,
 * answering with a lease id and its expiry; the daemon writes, then sends
 * `admissionRelease`, and main leaves the fence and reports its outcome. A
 * lease not released by its expiry ends `unknown`.
 */

type Target = { readonly projectId: string; readonly worktreeId: string };
type LeaseOutcome = 'applied' | 'superseded' | 'unknown';
type Admission =
  | {
      readonly kind: 'delegateSweep';
      readonly key: {
        readonly target: Target;
        readonly delegationId: string;
        readonly runGeneration: number;
      };
    }
  | {
      readonly kind: 'pipeline';
      readonly key: { readonly executionId: string };
    };

/** How long main holds a fence for the daemon's write. */
export const LEDGER_LEASE_MS = 10_000;

const leases = new Map<
  string,
  { release(outcome: LeaseOutcome): void; fence(): Promise<LeaseOutcome> }
>();

function acquire(admission: Admission): Promise<unknown> {
  return new Promise((answer) => {
    const leaseId = randomUUID();
    // Assigned below; a fence may enter `hold` before that returns.
    let fence: Promise<LeaseOutcome> = Promise.resolve('unknown');
    const hold = (signal?: AbortSignal): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        const end = (outcome: LeaseOutcome): void => {
          clearTimeout(timer);
          leases.delete(leaseId);
          if (outcome === 'applied') resolve();
          else reject(new Error(`Ledger lease ${outcome}`));
        };
        const timer = setTimeout(() => end('unknown'), LEDGER_LEASE_MS);
        signal?.addEventListener('abort', () => end('unknown'), { once: true });
        leases.set(leaseId, { release: end, fence: () => fence });
        answer({
          granted: true,
          leaseId,
          expiresAt: new Date(Date.now() + LEDGER_LEASE_MS).toISOString(),
        });
      });
    fence =
      admission.kind === 'delegateSweep'
        ? withLedgerDelegateSweepAdmission(
            admission.key.target,
            admission.key.delegationId,
            admission.key.runGeneration,
            hold,
          )
        : getLedgerPipelineAgentOwners()
            .withAdmission(admission.key.executionId, () => hold())
            .then(
              (): LeaseOutcome => 'applied',
              (): LeaseOutcome => 'unknown',
            );
    // A fence that settles without granting (superseded) answers that.
    void fence.then((outcome) => answer({ granted: false, outcome }));
  });
}

async function release(request: {
  readonly leaseId: string;
  readonly outcome: LeaseOutcome;
}): Promise<LeaseOutcome> {
  const lease = leases.get(request.leaseId);
  if (lease === undefined) return 'unknown';
  lease.release(request.outcome);
  return lease.fence();
}

/**
 * Main's answer to one of LG-3b's host-request ports, or undefined when the
 * port is not one of them.
 */
export function answerLedgerLifecycleHostRequest(
  port: string,
  args: unknown,
): Promise<unknown> | undefined {
  const a = args as Record<string, never>;
  switch (port) {
    case 'chatTabs':
      // The fields the Ledger's actor directory reads: no messages.
      return readChatTabsFile(a.projectId, a.worktreeId).then(({ tabs }) => ({
        tabs: tabs.map((tab) => ({
          kind: tab.kind,
          id: tab.id,
          title: tab.title,
          customTitle: tab.customTitle,
          description: tab.description,
          createdAt: tab.createdAt,
          transcript: { lastMessageAt: tab.transcript?.lastMessageAt },
        })),
      }));
    case 'lifecyclePersistence':
      return answerLedgerLifecycleRead(args as LedgerLifecycleRead);
    case 'worktreeCreatedAt':
      return getWorkspaceWorktreeCreatedAt(a.workspaceId, a.worktreeId);
    case 'workEntries':
      return readWorkEntriesFile(a.workspaceId).then(({ entries }) => ({
        entries: entries.map(({ id, createdAt }) => ({ id, createdAt })),
      }));
    case 'delegateGeneration':
      return readLedgerDelegateGeneration(a.target, a.delegationId);
    case 'chatArchived':
      return readLedgerChatArchived(a.target, a.chatId);
    case 'workspaceOwner':
      return readLedgerWorkspaceOwner(a.container);
    case 'globalScopes':
      return ledgerMirrorSupportsGlobalScopes({ live: a.live });
    case 'workNames':
      return readLedgerFeedWorkNames(a.container);
    case 'admissionAcquire':
      return acquire(args as Admission);
    case 'admissionRelease':
      return release(args as { leaseId: string; outcome: LeaseOutcome });
    default:
      return undefined;
  }
}
