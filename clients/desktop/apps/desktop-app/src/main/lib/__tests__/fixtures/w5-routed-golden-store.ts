import type * as TsxWorkerThreads from '../../../ledger/__tests__/fixtures/tsx-worker-threads';

jest.mock('node:worker_threads', () =>
  jest
    .requireActual<typeof TsxWorkerThreads>(
      '../../../ledger/__tests__/fixtures/tsx-worker-threads',
    )
    .createTsxWorkerThreads(),
);

import type { W5RecordPortTransport } from '@canopy/core-runtime/node/w5/record-port';
import type { W5CommitLogFileStore } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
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
  createWorkEntryAutoDeleteStore,
  type AutoDeleteResolveBranchResult,
  type WorkEntryAutoDeleteStore,
} from '@canopy/core-runtime/node/work-entries/auto-delete-store';
import type {
  CoreWorkEntryAutoDeleteArm,
  CoreWorkEntryAutoDeleteDisarmResult,
  CoreWorkEntryAutoDeleteResolveBranchResult,
} from '@canopy/protocol/canopy-core';
import * as botEntryGuard from '../../../bots/bot-entry-guard';
import {
  setDaemonWorkEntryAutoDeleteSenderForTests,
  type DaemonWorkEntryAutoDeleteSender,
} from '../../daemon-work-entry-auto-delete-route';
import {
  createDaemonWorkspaceMetadataRoute,
  registerDaemonWorkspaceMetadataRoute,
} from '../../daemon-workspace-metadata-route';
import { shutdownW5BoundaryHost } from './w5-boundary-host';

type StoreArm = Awaited<
  ReturnType<WorkEntryAutoDeleteStore['list']>
>['arms'][number];
type StoreDisarmResult = Awaited<
  ReturnType<WorkEntryAutoDeleteStore['disarm']>
>;

function toWireArm(arm: StoreArm): CoreWorkEntryAutoDeleteArm {
  const {
    forceBranchPins: pins,
    branchConfirmation: confirm,
    unmergedBranches: unmerged,
    ...rest
  } = arm;
  return {
    ...rest,
    ...(pins && { forceBranchPins: pins.map((pin) => ({ ...pin })) }),
    ...(confirm && {
      branchConfirmation: confirm.map((pin) => ({ ...pin })),
    }),
    ...(unmerged && { unmergedBranches: [...unmerged] }),
  };
}

function toWireDisarm(
  result: StoreDisarmResult,
): CoreWorkEntryAutoDeleteDisarmResult {
  return {
    disarmed: result.disarmed,
    previousArm: result.previousArm && toWireArm(result.previousArm),
  };
}

function toWireResolveBranch(
  result: AutoDeleteResolveBranchResult,
): CoreWorkEntryAutoDeleteResolveBranchResult {
  switch (result.status) {
    case 'disarmed':
      return {
        status: 'disarmed',
        previousArm: result.previousArm && toWireArm(result.previousArm),
      };
    case 'resolved':
      return { status: 'resolved', arm: toWireArm(result.arm) };
    case 'confirmation-changed':
      return {
        status: 'confirmation-changed',
        legacyReset: result.legacyReset,
      };
    case 'noop':
      return { status: 'noop' };
  }
}

export type RoutedW5GoldenStoreClose = (() => Promise<void>) & {
  readonly routeMetadata: () => void;
};

let sourceWorkerBundle: Uint8Array | undefined;
function buildSourceWorker(): Uint8Array {
  const [bundle] = buildSync({
    entryPoints: [join(__dirname, 'w5-commit-log-source-worker.ts')],
    outfile: 'w5-commit-log-worker.js',
    write: false,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['node:*'],
    logLevel: 'error',
  }).outputFiles;
  if (!bundle) throw new Error('The W5 worker was not bundled');
  return bundle.contents;
}

async function bundleSourceWorker(): Promise<string> {
  const bundle = (sourceWorkerBundle ??= buildSourceWorker());
  const folder = await mkdtemp(join(tmpdir(), 'w5-golden-worker-'));
  const outfile = join(folder, 'w5-commit-log-worker.js');
  try {
    await writeFile(outfile, bundle);
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
  return outfile;
}

export async function installRoutedW5GoldenStore(
  options: {
    wrapTransport?: (transport: W5RecordPortTransport) => W5RecordPortTransport;
    onStore?: (store: W5CommitLogFileStore) => void;
    routeMetadata?: boolean;
    observeMetadata?: (operation: string, params: unknown) => void;
  } = {},
): Promise<RoutedW5GoldenStoreClose> {
  await mkdir(getDataDir(), { recursive: true, mode: 0o700 });
  const dataRoot = await realpath(getDataDir());
  const root = join(dataRoot, 'workspaces');
  await mkdir(root, { recursive: true });
  const dbPath = join(dataRoot, 'w5', 'commit-log.sqlite');
  const repositoryRoot = resolve(__dirname, '../../../../../../..');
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
  const autoDeleteStore = createWorkEntryAutoDeleteStore({
    dataRoot: getDataDir(),
    platform: process.platform,
    guardBotStorage: (workspaceId, targets) =>
      botEntryGuard.guardBotStorage(workspaceId, targets),
    warn: () => undefined,
  });
  const withAbort = async <T>(
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> => {
    signal?.throwIfAborted();
    try {
      return await run();
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
  };
  const autoDeleteSender: DaemonWorkEntryAutoDeleteSender = {
    list: (workspaceId, opts) =>
      withAbort(opts?.signal, async () =>
        (
          await autoDeleteStore.list(
            {
              workspaceId,
              ...(opts?.checkBotStorage ? { checkBotStorage: true } : {}),
            },
            opts?.signal ? { signal: opts.signal } : {},
          )
        ).arms.map(toWireArm),
      ),
    upsert: (workspaceId, targetId, arm, signal) =>
      withAbort(signal, async () =>
        (
          await autoDeleteStore.set(
            { mode: 'upsert', workspaceId, targetId, arm },
            signal ? { signal } : {},
          )
        ).arms.map(toWireArm),
      ),
    disarm: (workspaceId, targetId, signal) =>
      withAbort(signal, async () =>
        toWireDisarm(
          await autoDeleteStore.disarm(
            { workspaceId, targetId },
            signal ? { signal } : {},
          ),
        ),
      ),
    resolveBranch: (request, signal) =>
      withAbort(signal, async () =>
        toWireResolveBranch(
          await autoDeleteStore.resolveBranch(
            request,
            signal ? { signal } : {},
          ),
        ),
      ),
    getArchiveOnMerge: () => autoDeleteStore.getArchiveOnMerge(),
    setArchiveOnMerge: (since, handled) =>
      autoDeleteStore.setArchiveOnMerge(since, handled),
    recordMergeAndArm: (request) => autoDeleteStore.recordMergeAndArm(request),
  };
  setDaemonWorkEntryAutoDeleteSenderForTests(autoDeleteSender);
  try {
    const transport = w5RecordPortTransport(await harness.connect());
    const store = createW5DaemonRecordStore({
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
    setDaemonWorkEntryAutoDeleteSenderForTests(undefined);
    unrouteMetadata();
    await harness.close();
    await shutdownW5BoundaryHost(host, dbPath);
    await removeBundle();
    throw error;
  }
  const close = async (): Promise<void> => {
    await settleDetachedWork();
    setDaemonWorkEntryAutoDeleteSenderForTests(undefined);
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
