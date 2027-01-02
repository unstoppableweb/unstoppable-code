import type { DelegationActorHost } from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import { createDelegationLedgerReads } from '@canopy/core-runtime/node/agent/delegation-actor/ledger-reads';
import type {
  LedgerDelegateLineageSource,
  LedgerDelegateLivenessSource,
  LedgerNewDelegateSource,
} from '@canopy/core-runtime/node/ledger/delegate-owners';
import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import type {
  LedgerDelegateGenerationSource,
  LedgerDelegateSweepAdmission,
} from '@canopy/core-runtime/node/ledger/session-end-sweep-ports';
import { isCustomBotWorkspace } from './delegation-control';

export interface DaemonLedgerDelegates {
  readonly live: LedgerDelegateLivenessSource;
  readonly takingOver: LedgerNewDelegateSource;
  readonly lineage: LedgerDelegateLineageSource;
  readonly generation: LedgerDelegateGenerationSource;
  readonly admission: LedgerDelegateSweepAdmission;
}

export function createDaemonLedgerDelegates(
  brokers: Pick<DelegationActorHost, 'existingActor' | 'whileIdle'>,
): DaemonLedgerDelegates {
  const reads = createDelegationLedgerReads(brokers);
  const worktreeOf = (
    container: LedgerContainer,
  ): { projectId: string; worktreeId: string } | undefined =>
    container.kind === 'code_worktree' &&
    !isCustomBotWorkspace(container.workspaceId)
      ? {
          projectId: container.workspaceId,
          worktreeId: container.worktreeId,
        }
      : undefined;
  return {
    live: async (container) => {
      const scope = worktreeOf(container);
      return scope ? reads.live(scope) : [];
    },
    takingOver: async (container, owner) => {
      const scope = worktreeOf(container);
      return scope ? reads.takingOver(scope, owner) : [];
    },
    lineage: async (container, owner) => {
      const scope = worktreeOf(container);
      return scope ? reads.descendants(scope, owner) : [];
    },
    generation: async (target, delegationId) =>
      isCustomBotWorkspace(target.projectId)
        ? 'gone'
        : reads.runGeneration(target, delegationId),
    admission: async (target, delegationId, runGeneration, apply) =>
      isCustomBotWorkspace(target.projectId)
        ? 'unknown'
        : reads.admitSessionEnd(target, delegationId, runGeneration, apply),
  };
}
