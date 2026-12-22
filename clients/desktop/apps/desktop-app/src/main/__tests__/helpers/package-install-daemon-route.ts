// CAN-9910 (Audit #430): the desktop route for
// `core.pipeline.packageInstalls.*`, served in process for goldens that drive
// install flows without a daemon. Each sender runs the same locked ledger
// writer the daemon composes, against the ledger path the test's `paths`
// (mocked or not) resolves at call time, so flows still observe real rows.
// Use as: jest.mock('<route path>', () =>
//   jest.requireActual('<this path>').packageInstallRouteInProcess());
import type * as PackageRoute from '../../lib/daemon-pipeline-package-route';
import type * as InstallStore from './package-install-writer';
import type * as Paths from '../../lib/paths';

function storeAndPath(): {
  store: typeof InstallStore;
  storePath: string;
} {
  /* eslint-disable @typescript-eslint/no-require-imports -- resolved per call so the test's module mocks apply */
  const store = require('./package-install-writer') as typeof InstallStore;
  const paths = require('../../lib/paths') as typeof Paths;
  /* eslint-enable @typescript-eslint/no-require-imports */
  return { store, storePath: paths.getPipelinePackageInstallStorePath() };
}

export function packageInstallRouteInProcess(): typeof PackageRoute {
  const actual = jest.requireActual<typeof PackageRoute>(
    '../../lib/daemon-pipeline-package-route',
  );
  // An ES module record, so `import()` in a test answers this same object
  // and a spy on it reaches every importer.
  const route: typeof PackageRoute & { __esModule: true } = {
    __esModule: true,
    ...actual,
    upsertPackageInstallInDaemon: async (record) => {
      const { store, storePath } = storeAndPath();
      await store.upsertCapabilityPackageInstall(storePath, record);
    },
    removePackageInstallInDaemon: async (owner, guard) => {
      const { store, storePath } = storeAndPath();
      await store.removeCapabilityPackageInstall(storePath, owner, guard);
    },
    insertPackageInstallIfAbsentInDaemon: async (record) => {
      const { store, storePath } = storeAndPath();
      return store.insertCapabilityPackageInstallIfAbsent(storePath, record);
    },
    restorePackageInstallInDaemon: async (owner, expected, replacement) => {
      const { store, storePath } = storeAndPath();
      return store.restoreCapabilityPackageInstall(
        storePath,
        owner,
        expected,
        replacement,
      );
    },
    releasePackageInstallsInDaemon: async (packageDigest, observed) => {
      const { store, storePath } = storeAndPath();
      return store.releasePackageInstalls(storePath, packageDigest, observed);
    },
    repinPackageInstallLocalContentInDaemon: async (owner, expected, next) => {
      const { store, storePath } = storeAndPath();
      return store.repinCapabilityPackageInstallLocalContent(
        storePath,
        owner,
        expected,
        next,
      );
    },
  };
  return route;
}
