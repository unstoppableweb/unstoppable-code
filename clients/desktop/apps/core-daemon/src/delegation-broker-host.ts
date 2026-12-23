/**
 * CAN-9909 B2b: the daemon's delegation broker actor host. One broker actor
 * per worktree scope, over the scope's `delegation` directory under the
 * daemon's data root (the same directory `core.managedDelegation.*` control
 * resolves), with B1's transcript port over the chat host's live repository
 * and that repository's generation-store readiness. With no transcript port
 * (Electron main owns chat storage, or there is no chat host), no actor is
 * built, so the daemon never becomes a second delegation writer. Child runs
 * (B4, `attachChildRuns` with `./delegation-child-runs`) open admission;
 * parent tools (B5) are what will send it delegate requests.
 */
import {
  DelegationActorHost,
  type DelegationActorChildRuns,
  type DelegationActorHostOptions,
} from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import { ManagedDelegationLifetimeService } from '@canopy/core-runtime/node/agent/delegation-actor/actor-policy';
import type { RuntimeService } from '@canopy/core-runtime';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import type { DaemonAgentHost } from './agent-host';
import {
  createDaemonDelegationDirectory,
  isCustomBotWorkspace,
  readLifetimeLimitPreference,
} from './delegation-control';

/**
 * CAN-9909 B4: the broker actors, with their child runs attached late. The
 * agent worker that runs children is composed after this host, so its actors
 * keep admission closed until `attachChildRuns`, which they read at admission
 * time. One attachment at a time; its release closes admission again.
 */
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

export function createDaemonDelegationBrokerHost(options: {
  readonly dataRoot: string;
  /** The composed agent host, read on every build; undefined while none is composed. */
  readonly agentHost: () => DaemonAgentHost | undefined;
  readonly lifetimeCap?: number;
  /** The daemon's delegation host ports, held by each actor before its first storage read. */
  readonly hostPorts: DelegationActorHostOptions['hostPorts'];
  /** The rows deciding record writes; tests inject them (default: compiled). */
  readonly ownership?: readonly StorageOwnershipRow[];
}): DaemonDelegationBrokerHost {
  const { dataRoot, agentHost } = options;
  const lifetime = new ManagedDelegationLifetimeService(
    options.lifetimeCap === undefined
      ? {}
      : { measuredCap: options.lifetimeCap },
  );
  return new DaemonDelegationBrokerHost({
    directory: createDaemonDelegationDirectory(dataRoot),
    // Custom Bots stay behind Electron main's Bot entry guard.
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
    // Fails closed: an unreadable preferences file builds no actor.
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

/**
 * The agent host, whose cancel-work stop phase first closes every broker
 * actor, so no broker writes after the chat repository drains (phase 5).
 */
export function withDaemonDelegationBrokers(
  host: DaemonAgentHost,
  brokers: DaemonDelegationBrokerHost,
): DaemonAgentHost {
  const { service } = host;
  const cancelWork = service.stop?.[3];
  const stop: RuntimeService['stop'] = {
    ...service.stop,
    3: async (signal) => {
      // CAN-9908 L2-B3a: no root admits a steer or row once brokers close;
      // the chat host's stop reports and retries a failed withdrawal.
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
