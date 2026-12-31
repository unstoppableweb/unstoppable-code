import type { DelegationActorWorkspaces } from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import type {
  createDaemonDelegationWorkspaces,
  manageDaemonDelegatedWorkspace,
} from './agent-delegated-workspaces';

export interface DaemonDelegationWorkspaces extends DelegationActorWorkspaces {
  manage(
    ...command: Parameters<typeof manageDaemonDelegatedWorkspace>
  ): Promise<void>;
}

export function lazyDaemonDelegationWorkspaces(
  host: Parameters<typeof createDaemonDelegationWorkspaces>[0],
): DaemonDelegationWorkspaces {
  let loaded: Promise<DaemonDelegationWorkspaces> | undefined;
  const workspaces = (): Promise<DaemonDelegationWorkspaces> =>
    (loaded ??= import('./agent-delegated-workspaces').then((module) => ({
      ...module.createDaemonDelegationWorkspaces(host),
      manage: module.manageDaemonDelegatedWorkspace,
    })));
  return {
    create: async (input) => (await workspaces()).create(input),
    reconcile: async (input) => (await workspaces()).reconcile(input),
    rollback: async (input) => (await workspaces()).rollback(input),
    manage: async (...command) => (await workspaces()).manage(...command),
  };
}
