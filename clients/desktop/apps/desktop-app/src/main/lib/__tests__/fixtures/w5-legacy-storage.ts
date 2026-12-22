import type * as CoreStorage from '@canopy/core-runtime/storage';
import type * as AgentHosting from '@canopy/core-runtime/node/agent/hosting';

const W5_NAMESPACES = [
  'workspace_index',
  'workspace_manifest',
  'worktree_list',
];

/** Historical Electron baseline only; production cannot select these rows. */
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
    // Read when a test asks, never in this factory: the hosting module
    // imports the storage module this factory is building.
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
    /**
     * CAN-6995: the agent host rows as they were before this build handed
     * them to the daemon, for a test that pins the `in_process` chat route.
     * Production cannot select these rows; `false` restores the compiled
     * ones.
     */
    setAgentHostInProcessForTest: (enabled: boolean): void => {
      agentHostInProcess = enabled;
      apply();
    },
  };
}

/** The test-only setters `createLegacyW5StorageMock` adds. */
export interface LegacyW5StorageControls {
  setDaemonOwnedForTest(namespaceIds: readonly string[]): void;
  setAgentHostInProcessForTest(enabled: boolean): void;
}

/** The setters of the storage mock the calling test file installed. */
export function legacyW5StorageControls(): LegacyW5StorageControls {
  return jest.requireMock<LegacyW5StorageControls>(
    '@canopy/core-runtime/storage',
  );
}
