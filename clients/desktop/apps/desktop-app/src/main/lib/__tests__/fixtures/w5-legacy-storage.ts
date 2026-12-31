import type * as CoreStorage from '@canopy/core-runtime/storage';
import type * as AgentHosting from '@canopy/core-runtime/node/agent/hosting';

const W5_NAMESPACES = [
  'workspace_index',
  'workspace_manifest',
  'worktree_list',
];

export function createLegacyW5StorageMock(): object {
  const actual = jest.requireActual<typeof CoreStorage>(
    '@canopy/core-runtime/storage',
  );
  const legacy: CoreStorage.StorageOwnershipRow[] =
    actual.STORAGE_OWNERSHIP.map((row) =>
      W5_NAMESPACES.includes(row.id)
        ? {
            ...row,
            transitionOwner: 'legacy',
            currentWriters: ['electron_main'],
          }
        : row,
    );
  const rows = [...legacy];
  let daemonOwned: readonly string[] = [];
  let agentHostInProcess = false;
  const apply = (): void => {
    const agentHost: readonly string[] = agentHostInProcess
      ? jest.requireActual<typeof AgentHosting>(
          '@canopy/core-runtime/node/agent/hosting',
        ).AGENT_HOST_NAMESPACES
      : [];
    legacy.forEach((row, index) => {
      rows[index] = daemonOwned.includes(row.id)
        ? { ...row, transitionOwner: 'daemon', currentWriters: [] }
        : agentHost.includes(row.id)
          ? {
              ...row,
              transitionOwner: 'legacy',
              currentWriters: ['electron_main'],
            }
          : row;
    });
  };
  return {
    ...actual,
    STORAGE_OWNERSHIP: rows,
    setDaemonOwnedForTest: (namespaceIds: readonly string[]): void => {
      daemonOwned = namespaceIds;
      apply();
    },
    setAgentHostInProcessForTest: (enabled: boolean): void => {
      agentHostInProcess = enabled;
      apply();
    },
  };
}

export interface LegacyW5StorageControls {
  setDaemonOwnedForTest(namespaceIds: readonly string[]): void;
  setAgentHostInProcessForTest(enabled: boolean): void;
}

export function legacyW5StorageControls(): LegacyW5StorageControls {
  return jest.requireMock<LegacyW5StorageControls>(
    '@canopy/core-runtime/storage',
  );
}
