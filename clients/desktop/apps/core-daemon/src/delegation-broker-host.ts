import {
  DelegationActorHost,
  type DelegationActorChildRuns,
  type DelegationActorHostOptions,
  type DelegationSessionEnd,
} from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import { ManagedDelegationLifetimeService } from '@canopy/core-runtime/node/agent/delegation-actor/actor-policy';
import { notifyLedgerSessionEnded } from '@canopy/core-runtime/node/ledger/session-end-sweep-ports';
import type { RuntimeService } from '@canopy/core-runtime';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import type { DaemonAgentHost } from './agent-host';
import {
  createDaemonDelegationDirectory,
  isCustomBotWorkspace,
  readLifetimeLimitPreference,
} from './delegation-control';

export class DaemonDelegationBrokerHost extends DelegationActorHost {
  private childRuns: DelegationActorChildRuns | undefined;

  constructor(options: Omit<DelegationActorHostOptions, 'childRuns'>) {
    const self: { host?: DaemonDelegationBrokerHost } = {};
    super({ ...options, childRuns: () => self.host?.childRuns });
    self.host = this;
  }

  attachChildRuns(childRuns: DelegationActorChildRuns): () => void {
    if (this.childRuns)
      throw new Error('Delegation child runs are already attached.');
    this.childRuns = childRuns;
    return (): void => {
      if (this.childRuns === childRuns) this.childRuns = undefined;
    };
  }
}

function reportDelegateEnd({
  parent: { projectId, worktreeId, chatId },
  delegationId,
  parentDelegationId,
  runGeneration,
  settledAt,
}: DelegationSessionEnd): void {
  void notifyLedgerSessionEnded({
    target: { projectId, worktreeId },
    actor: { kind: 'managed_delegation', originKey: delegationId },
    recipient: parentDelegationId
      ? { kind: 'managed_delegation', originKey: parentDelegationId }
      : { kind: 'chat', originKey: chatId },
    reason: 'delegate_settled',
    transitionKey: `managed-delegation:${chatId}:${delegationId}:${runGeneration}`,
    transitionAt: new Date(settledAt).toISOString(),
    runGeneration,
  });
}

export function createDaemonDelegationBrokerHost(options: {
  readonly dataRoot: string;
  readonly agentHost: () => DaemonAgentHost | undefined;
  readonly lifetimeCap?: number;
  readonly hostPorts: DelegationActorHostOptions['hostPorts'];
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly workspaces?: DelegationActorHostOptions['workspaces'];
}): DaemonDelegationBrokerHost {
  const { dataRoot, agentHost } = options;
  const lifetime = new ManagedDelegationLifetimeService(
    options.lifetimeCap === undefined
      ? {}
      : { measuredCap: options.lifetimeCap },
  );
  return new DaemonDelegationBrokerHost({
    directory: createDaemonDelegationDirectory(dataRoot),
    refuseScope: ({ projectId }) => isCustomBotWorkspace(projectId),
    transcriptPort: (scope) => agentHost()?.delegationTranscriptPort?.(scope),
    generationStoreReadiness: (scope) => {
      const repository = agentHost()?.repository?.();
      if (!repository)
        return Promise.reject(
          new Error('The daemon chat host is not running.'),
        );
      return repository.generationStoreReadiness(scope);
    },
    lifetime,
    hostPorts: options.hostPorts,
    ...(options.ownership && { ownership: options.ownership }),
    ...(options.workspaces && { workspaces: options.workspaces }),
    onSettled: reportDelegateEnd,
    lifetimeSetting: async () => {
      const preference = await readLifetimeLimitPreference(dataRoot);
      if (!preference.readable)
        throw new Error('The delegation lifetime preference is unreadable.');
      return preference.value === undefined
        ? undefined
        : lifetime.normalize(preference.value);
    },
  });
}

export function withDaemonDelegationBrokers(
  host: DaemonAgentHost,
  brokers: DaemonDelegationBrokerHost,
): DaemonAgentHost {
  const { service } = host;
  const cancelWork = service.stop?.[3];
  const stop: RuntimeService['stop'] = {
    ...service.stop,
    3: async (signal) => {
      void host.delegationRoots?.close().catch(() => undefined);
      try {
        await brokers.close();
      } finally {
        await cancelWork?.(signal);
      }
    },
  };
  return { ...host, service: { ...service, stop } };
}
