import { randomUUID } from 'node:crypto';
import {
  answerLedgerLifecycleRead,
  type LedgerLifecycleRead,
} from '@canopy/core-runtime/node/ledger/lifecycle-persistence';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import { readWorkEntriesFile } from '../lib/cowork-work-entries-file';
import { getWorkspaceWorktreeCreatedAt } from '../lib/workspace-persistence';
import { getLedgerPipelineAgentOwners } from '@canopy/core-runtime/node/ledger/pipeline-agent-owners';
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

export const LEDGER_LEASE_MS = 10_000;

const leases = new Map<
  string,
  { release(outcome: LeaseOutcome): void; fence(): Promise<LeaseOutcome> }
>();

function acquire(admission: Admission): Promise<unknown> {
  return new Promise((answer) => {
    const leaseId = randomUUID();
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

export function answerLedgerLifecycleHostRequest(
  port: string,
  args: unknown,
): Promise<unknown> | undefined {
  const a = args as Record<string, never>;
  switch (port) {
    case 'chatTabs':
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
