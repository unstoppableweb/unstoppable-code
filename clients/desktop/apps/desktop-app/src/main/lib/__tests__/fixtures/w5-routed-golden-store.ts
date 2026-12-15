import type * as TsxWorkerThreads from '../../../ledger/__tests__/fixtures/tsx-worker-threads';

jest.mock('node:worker_threads', () =>
  jest
    .requireActual<
      typeof TsxWorkerThreads
    >('../../../ledger/__tests__/fixtures/tsx-worker-threads')
    .createTsxWorkerThreads(),
);

import type { W5RecordPortTransport } from '@canopy/core-runtime/node/w5/record-port';
import type { W5CommitLogFileStore } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buildSync } from 'esbuild';
import { W5CommitLogHost } from '@canopy/core-runtime/node/w5/commit-log-host';
import { startW5DaemonRecordHarness } from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-daemon-record-harness';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { getDataDir, getWorkspacesRootDir } from '../../paths';
import { __setDesktopW5FileStoreForTests } from '../../w5-commit-log-file-store';
import { nodeW5FileStore } from '../../w5-file-store';
import {
  createW5DaemonRecordStore,
  installW5DaemonRecordStoreForTests,
  w5RecordPortTransport,
} from '../../w5-daemon-record-store';
import {
  createDaemonWorkspaceMetadataRoute,
  registerDaemonWorkspaceMetadataRoute,
} from '../../daemon-workspace-metadata-route';
import { shutdownW5BoundaryHost } from './w5-boundary-host';

/**
 * Closes the store. `routeMetadata` registers main's metadata route to the
 * hosted commands again (a no-op without `routeMetadata`): a desktop runtime
 * created later registers its own route, which the newest registration
 * replaces.
 */
export type RoutedW5GoldenStoreClose = (() => Promise<void>) & {
  readonly routeMetadata: () => void;
};

/**
 * Jest runs TypeScript sources, so the source worker entry would load its
 * whole module graph through tsx on every worker start: about 1.5 s of CPU,
 * paid again by every store, which outlasted a 5 s beforeEach on loaded CI
 * shards (CAN-10182). Bundle the same entry instead, as the daemon ships it;
 * the worker then starts in a fraction of that. The store owns the bundle's
 * folder and removes it once its worker has exited.
 */
async function bundleSourceWorker(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'w5-golden-worker-'));
  const outfile = join(folder, 'w5-commit-log-worker.js');
  try {
    buildSync({
      entryPoints: [join(__dirname, 'w5-commit-log-source-worker.ts')],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['node:*'],
      logLevel: 'error',
    });
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
  return outfile;
}

/** Real authority and framed record port; no Electron canonical-write exception. */
export async function installRoutedW5GoldenStore(
  options: {
    wrapTransport?: (transport: W5RecordPortTransport) => W5RecordPortTransport;
    onStore?: (store: W5CommitLogFileStore) => void;
    /**
     * Host the daemon's metadata commands and register main's route to them,
     * the only decider of `core.workspace.update` and `.reorder` (CAN-9912 C1).
     */
    routeMetadata?: boolean;
    /** Each metadata command main's route sends to the hosted commands. */
    observeMetadata?: (operation: string, params: unknown) => void;
  } = {},
): Promise<RoutedW5GoldenStoreClose> {
  await mkdir(getDataDir(), { recursive: true, mode: 0o700 });
  const dataRoot = await realpath(getDataDir());
  const root = join(dataRoot, 'workspaces');
  await mkdir(root, { recursive: true });
  const dbPath = join(dataRoot, 'w5', 'commit-log.sqlite');
  const repositoryRoot = resolve(__dirname, '../../../../../../..');
  // Match the native CI addon override and build-owned-child.mjs default output.
  const confinementAddon =
    process.platform === 'win32'
      ? resolve(
          repositoryRoot,
          process.env.CANOPY_OWNED_CHILD_ADDON ||
            `.cache/native-owned-child/win32-${process.arch}/core-owned-child.node`,
        )
      : undefined;
  const workerEntry = await bundleSourceWorker();
  const removeBundle = (): Promise<void> =>
    rm(dirname(workerEntry), { recursive: true, force: true });
  const host = new W5CommitLogHost({
    dbPath,
    root,
    dataRoot,
    workerEntry,
    confinementAddon,
  });
  const harness = await startW5DaemonRecordHarness({
    host,
    hostedMetadata: options.routeMetadata === true,
  });
  let restore = (): void => undefined;
  let unrouteMetadata = (): void => undefined;
  let routeMetadata = (): void => undefined;
  try {
    const transport = w5RecordPortTransport(await harness.connect());
    const store = createW5DaemonRecordStore({
      // The interface projects its selected path; the authority anchors realpath.
      root: getWorkspacesRootDir(),
      transport: options.wrapTransport?.(transport) ?? transport,
    });
    restore = installW5DaemonRecordStoreForTests(store);
    options.onStore?.(store);
    if (options.routeMetadata === true) {
      const client = await harness.connectMetadata();
      const observe = options.observeMetadata;
      const session = observe
        ? {
            signal: client.signal,
            manifest: client.manifest,
            instruction: ((
              operation: string,
              params: unknown,
              call: unknown,
            ): Promise<unknown> => {
              observe(operation, params);
              return (
                client.instruction as (
                  operation: string,
                  params: unknown,
                  call: unknown,
                ) => Promise<unknown>
              )(operation, params, call);
            }) as typeof client.instruction,
          }
        : client;
      const route = createDaemonWorkspaceMetadataRoute({
        platform: 'linux',
        session: () => Promise.resolve(session as never),
        unreachableReason: () => null,
      });
      routeMetadata = (): void => {
        unrouteMetadata();
        unrouteMetadata = registerDaemonWorkspaceMetadataRoute(route);
      };
      routeMetadata();
    }
  } catch (error) {
    unrouteMetadata();
    await harness.close();
    await shutdownW5BoundaryHost(host, dbPath);
    await removeBundle();
    throw error;
  }
  const close = async (): Promise<void> => {
    await settleDetachedWork();
    unrouteMetadata();
    restore();
    __setDesktopW5FileStoreForTests(nodeW5FileStore);
    try {
      await harness.close();
    } finally {
      await shutdownW5BoundaryHost(host, dbPath);
      await removeBundle();
    }
  };
  return Object.assign(close, {
    routeMetadata: (): void => routeMetadata(),
  });
}
