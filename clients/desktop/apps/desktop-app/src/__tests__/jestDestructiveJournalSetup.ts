import type * as JournalClient from '../main/canopy-runtime/daemon-destructive-journal-client';
import type * as JournalStore from '@canopy/core-runtime/node/w5/destructive-journal-store';
import type * as Protocol from '@canopy/protocol/canopy-core';
import type * as PathsModule from '../main/lib/paths';
import type * as PathNs from 'node:path';
import type * as FlushModule from '@canopy/core-platform/directory-flush';
import type * as RenameModule from '@canopy/core-platform/rename-with-retry';

// The destructive lifecycle journal's store is the core daemon's (CAN-9912
// D3-3a / inspect). Main's tests have no daemon, so the owner calls are
// answered in process by the daemon's own store over the test's data root,
// every request and reply checked against the wire schemas. The daemon suite
// (apps/core-daemon/src/__tests__/w5-destructive-journal-suite.ts) covers the
// owner grants and the lease; a suite takes the daemon away with
// jest.spyOn(destructiveJournalTransport, 'read' | 'write').
jest.mock('../main/canopy-runtime/daemon-destructive-journal-client', () => {
  const actual = jest.requireActual<typeof JournalClient>(
    '../main/canopy-runtime/daemon-destructive-journal-client',
  );
  const protocol = jest.requireActual<typeof Protocol>(
    '@canopy/protocol/canopy-core',
  );
  const { createDestructiveJournalStore } = jest.requireActual<
    typeof JournalStore
  >('@canopy/core-runtime/node/w5/destructive-journal-store');
  const stores = new Map<
    string,
    ReturnType<typeof createDestructiveJournalStore>
  >();
  const storeForCurrentRoot = (): ReturnType<
    typeof createDestructiveJournalStore
  > => {
    // Resolved per call, so a suite's own path mock still decides the root.
    const { getW5DestructiveLifecycleDir } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../main/lib/paths') as typeof PathsModule;
    const path = jest.requireActual<typeof PathNs>('node:path');
    const dataRoot = path.dirname(path.dirname(getW5DestructiveLifecycleDir()));
    let store = stores.get(dataRoot);
    if (!store) {
      store = createDestructiveJournalStore({
        dataRoot,
        flushDirectory: (path) =>
          jest
            .requireActual<
              typeof FlushModule
            >('@canopy/core-platform/directory-flush')
            .flushDirectory(path),
        rename: (source, target) =>
          jest
            .requireActual<
              typeof RenameModule
            >('@canopy/core-platform/rename-with-retry')
            .renameWithRetry(source, target),
      });
      stores.set(dataRoot, store);
    }
    return store;
  };
  actual.destructiveJournalTransport.read = async (
    params,
  ): Promise<Protocol.CoreWorktreeRecoveryJournalReadResult> => {
    protocol.CoreWorktreeRecoveryJournalReadParamsSchema.parse(params);
    return protocol.CoreWorktreeRecoveryJournalReadResultSchema.parse(
      await storeForCurrentRoot().inspect(),
    );
  };
  actual.destructiveJournalTransport.write = async (
    params,
  ): Promise<Protocol.CoreWorktreeRecoveryJournalWriteResult> => {
    return protocol.CoreWorktreeRecoveryJournalWriteResultSchema.parse(
      await storeForCurrentRoot().write(
        protocol.CoreWorktreeRecoveryJournalWriteParamsSchema.parse(params),
      ),
    );
  };
  return actual;
});
