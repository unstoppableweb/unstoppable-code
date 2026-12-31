import { mkdirSync, rmSync } from 'node:fs';
import { lstat, mkdir, realpath, rename, rm, rmdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  STORAGE_OWNERSHIP,
  StorageOutcomeUnknownError,
  assertAdmittedWriter,
  assertStorageWriteAllowed,
  isStorageOutcomeUnknownError,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '../../../storage';
import { pruneDamagedCopies } from '../../damaged-copies';
import { assertRowWritable } from '../../storage-records';
import { validateId } from '../../identifiers';
import {
  createDurableAtomicInstall,
  renameWithRetry,
  type DurableInstallClaim,
} from './atomic-install';
import type { PipelineAssetEnvironment } from './assets';
import type {
  PipelineInstallJournalEnvironment,
  PipelineInstallJournalRecord,
} from './install-journal';

export const DAEMON_PIPELINE_ASSETS_MODULE =
  'packages/core-runtime/src/node/pipeline/store/daemon-assets.ts';

export function pipelineAssetsDir(dataRoot: string, id: string): string {
  validateId(id, 'pipeline data id');
  return join(dataRoot, 'pipeline-data', id, 'assets');
}

export function pipelineAssetsManifestPath(
  dataRoot: string,
  id: string,
): string {
  validateId(id, 'pipeline data id');
  return join(dataRoot, 'pipeline-data', id, 'assets.json');
}

export interface DaemonPipelineAssetEnvironmentOptions {
  readonly dataRoot: string;
  readonly flushDirectorySync: (directory: string) => void;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly platform: StorageHostPlatform;
}

export function createDaemonPipelineAssetEnvironment(
  options: DaemonPipelineAssetEnvironmentOptions,
): PipelineAssetEnvironment {
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  const install = createDurableAtomicInstall(options.flushDirectorySync);
  const claim = {
    namespace: 'pipeline_data' as const,
    writer: 'daemon' as const,
    module: DAEMON_PIPELINE_ASSETS_MODULE,
    ...(options.ownership && { ownership: options.ownership }),
    platform: options.platform,
  };
  const admit = (): void => {
    assertAdmittedWriter(
      claim.namespace,
      claim.writer,
      claim.module,
      ownership,
      options.platform,
    );
  };
  const assetsDir = (id: string): string =>
    pipelineAssetsDir(options.dataRoot, id);
  return {
    assetsDir,
    manifestPath: (id) => pipelineAssetsManifestPath(options.dataRoot, id),
    assertWritable: () => {
      assertStorageWriteAllowed(
        'pipeline_definitions',
        'daemon',
        ownership,
        options.platform,
      );
      assertStorageWriteAllowed(
        'pipeline_data',
        'daemon',
        ownership,
        options.platform,
      );
    },
    createAssetFolder: (id, relativeFolder) => {
      admit();
      mkdirSync(
        resolve(assetsDir(id), ...relativeFolder.split('/')),
        relativeFolder === '.' ? { recursive: true } : {},
      );
      return Promise.resolve();
    },
    writeAssetFile: (id, relativePath, bytes, mode) => {
      install(
        resolve(assetsDir(id), ...relativePath.split('/')),
        bytes,
        claim,
        mode,
      );
      return Promise.resolve();
    },
    moveAssetFile: (id, fromRelativePath, toRelativePath) => {
      admit();
      const destination = resolve(assetsDir(id), ...toRelativePath.split('/'));
      renameWithRetry(
        resolve(assetsDir(id), ...fromRelativePath.split('/')),
        destination,
      );
      try {
        options.flushDirectorySync(dirname(destination));
      } catch (error) {
        throw new StorageOutcomeUnknownError('directory_flush', error);
      }
      return Promise.resolve();
    },
    removeAssetFolder: (id, relativeFolder) => {
      admit();
      rmSync(resolve(assetsDir(id), ...relativeFolder.split('/')), {
        recursive: true,
        force: true,
      });
      return Promise.resolve();
    },
    writeManifest: (id, text) => {
      const manifestPath = pipelineAssetsManifestPath(options.dataRoot, id);
      mkdirSync(dirname(manifestPath), { recursive: true });
      install(manifestPath, text, claim);
      return Promise.resolve();
    },
  };
}

export type DaemonInstallJournalRefusal =
  | 'outside_root'
  | 'dotdot_segment'
  | 'root_target'
  | 'cross_root_rename'
  | 'link_on_path'
  | 'unsafe_id';

export class DaemonInstallJournalWriteRefusedError extends Error {
  readonly reason: DaemonInstallJournalRefusal;

  constructor(reason: DaemonInstallJournalRefusal) {
    super(`Refused a pipeline install journal write (${reason})`);
    this.name = 'DaemonInstallJournalWriteRefusedError';
    this.reason = reason;
  }
}

type JournalNamespace = 'pipeline_install_intents' | 'pipeline_data';

interface JournalRoot {
  readonly namespace: JournalNamespace;
  readonly folder: string;
}

const STORED_PIPELINE_ID = /^[A-Za-z0-9_-]+$/;

export interface DaemonPipelineInstallJournalEnvironmentOptions<TReceipt> {
  readonly dataRoot: string;
  readonly flushDirectorySync: (directory: string) => void;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly platform: StorageHostPlatform;
  readonly definitions: PipelineInstallJournalEnvironment<
    TReceipt,
    PipelineInstallJournalRecord
  >['definitions'];
  readonly pipelineService: PipelineInstallJournalEnvironment<
    TReceipt,
    PipelineInstallJournalRecord
  >['pipelineService'];
  readonly deleteUserPipelineLocalMetadata: (definitionId: string) => void;
  readonly isInstallReceipt: (value: unknown) => value is TReceipt;
  readonly warn: (message: string, context?: unknown) => void;
}

export function createDaemonPipelineInstallJournalEnvironment<TReceipt>(
  options: DaemonPipelineInstallJournalEnvironmentOptions<TReceipt>,
): PipelineInstallJournalEnvironment<TReceipt, PipelineInstallJournalRecord> {
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  const install = createDurableAtomicInstall(options.flushDirectorySync);
  const dataRoot = resolve(options.dataRoot);
  const intentsRoot: JournalRoot = {
    namespace: 'pipeline_install_intents',
    folder: join(dataRoot, 'pipeline-install-intents'),
  };
  const dataStoreRoot: JournalRoot = {
    namespace: 'pipeline_data',
    folder: join(dataRoot, 'pipeline-data'),
  };
  const roots = [intentsRoot, dataStoreRoot];
  const refuse = (reason: DaemonInstallJournalRefusal): never => {
    throw new DaemonInstallJournalWriteRefusedError(reason);
  };
  const claim = (namespace: JournalNamespace): DurableInstallClaim => ({
    namespace,
    writer: 'daemon' as const,
    module: DAEMON_PIPELINE_ASSETS_MODULE,
    ...(options.ownership && { ownership: options.ownership }),
    platform: options.platform,
  });
  const admit = (namespace: JournalNamespace): void => {
    assertAdmittedWriter(
      namespace,
      'daemon',
      DAEMON_PIPELINE_ASSETS_MODULE,
      ownership,
      options.platform,
    );
  };
  const rootOf = (target: string): JournalRoot => {
    if (target.split(/[\\/]+/).includes('..')) refuse('dotdot_segment');
    if (!isAbsolute(target)) refuse('outside_root');
    const resolved = resolve(target);
    const root = roots.find(
      ({ folder }) => resolved === folder || resolved.startsWith(folder + sep),
    );
    return root ?? refuse('outside_root');
  };
  const entryOf = (target: string): JournalRoot => {
    const root = rootOf(target);
    if (resolve(target) === root.folder) refuse('root_target');
    return root;
  };
  const assertRealFolders = async (
    root: JournalRoot,
    folder: string,
  ): Promise<void> => {
    let current = root.folder;
    let deepest: string | undefined;
    const segments = relative(root.folder, resolve(folder))
      .split(sep)
      .filter(Boolean);
    for (const segment of ['', ...segments]) {
      if (segment) current = join(current, segment);
      let stats: Awaited<ReturnType<typeof lstat>>;
      try {
        stats = await lstat(current);
      } catch (error) {
        if (
          error !== null &&
          typeof error === 'object' &&
          Reflect.get(error, 'code') === 'ENOENT'
        )
          break;
        throw error;
      }
      if (stats.isSymbolicLink() || !stats.isDirectory())
        refuse('link_on_path');
      deepest = current;
    }
    if (deepest === undefined) return;
    const [realRoot, realFolder] = await Promise.all([
      realpath(root.folder),
      realpath(deepest),
    ]);
    if (realFolder !== realRoot && !realFolder.startsWith(realRoot + sep))
      refuse('link_on_path');
  };
  const admitEntry = async (target: string): Promise<JournalNamespace> => {
    const root = entryOf(target);
    await assertRealFolders(root, dirname(resolve(target)));
    admit(root.namespace);
    return root.namespace;
  };
  const assetsDir = (definitionId: string): string => {
    if (!STORED_PIPELINE_ID.test(definitionId)) refuse('unsafe_id');
    return join(dataStoreRoot.folder, definitionId, 'assets');
  };
  const removals = new Map<string, 'undone' | 'deleted'>();
  return {
    getPipelineInstallIntentsDir: () => intentsRoot.folder,
    getDataDir: () => dataRoot,
    getPipelineAssetsDir: assetsDir,
    getPipelineAssetsManifestPath: (definitionId) =>
      join(dirname(assetsDir(definitionId)), 'assets.json'),
    assertWritable: () => {
      assertStorageWriteAllowed(
        'pipeline_definitions',
        'daemon',
        ownership,
        options.platform,
      );
      assertStorageWriteAllowed(
        'pipeline_data',
        'daemon',
        ownership,
        options.platform,
      );
      assertStorageWriteAllowed(
        'pipeline_install_intents',
        'daemon',
        ownership,
        options.platform,
      );
      return assertRowWritable(dataRoot, 'pipeline_install_intents', 'daemon');
    },
    createDirectoryDurably: async (directoryPath) => {
      const root = rootOf(directoryPath);
      admit(root.namespace);
      await assertRealFolders(root, directoryPath);
      await mkdir(resolve(directoryPath), { recursive: true });
      await assertRealFolders(root, directoryPath);
      try {
        options.flushDirectorySync(dirname(root.folder));
        options.flushDirectorySync(root.folder);
      } catch (error) {
        throw new StorageOutcomeUnknownError('directory_flush', error);
      }
    },
    syncDirectory: (directoryPath) => {
      rootOf(directoryPath);
      options.flushDirectorySync(directoryPath);
      return Promise.resolve();
    },
    writeFileAtomically: async (targetPath, data, writeOptions) => {
      const namespace = await admitEntry(targetPath);
      install(resolve(targetPath), data, claim(namespace), writeOptions.mode);
    },
    writeStoreFileDurably: async (targetPath, data, writeOptions) => {
      const namespace = await admitEntry(targetPath);
      try {
        install(resolve(targetPath), data, claim(namespace), writeOptions.mode);
      } catch (error) {
        if (!isStorageOutcomeUnknownError(error)) throw error;
        options.warn(
          '[storage] Store file installed, but its folder flush failed',
          { namespace, stage: error.stage },
        );
      }
    },
    definitions: options.definitions,
    pipelineService: options.pipelineService,
    deleteUserPipelineLocalMetadata: options.deleteUserPipelineLocalMetadata,
    isInstallReceipt: options.isInstallReceipt,
    noteDefinitionRemoved: (definitionId, removal) => {
      removals.set(definitionId, removal);
    },
    definitionRemoval: (definitionId) => removals.get(definitionId),
    warn: options.warn,
    setTimeout: (run, waitMs) => setTimeout(run, waitMs),
    clearTimeout: (timer) => {
      clearTimeout(timer);
    },
    removePath: async (target, removeOptions) => {
      await admitEntry(target);
      await rm(resolve(target), removeOptions);
    },
    removeEmptyFolder: async (folder) => {
      await admitEntry(folder);
      await rmdir(resolve(folder));
    },
    renamePath: async (source, destination) => {
      const from = entryOf(source);
      const to = entryOf(destination);
      if (from.namespace !== to.namespace) refuse('cross_root_rename');
      await admitEntry(source);
      await admitEntry(destination);
      await rename(resolve(source), resolve(destination));
    },
    makeFolder: async (folder, folderOptions) => {
      await admitEntry(folder);
      await mkdir(resolve(folder), folderOptions);
    },
    pruneDamagedCopies: async (names) => {
      const root = rootOf(names.directory);
      await assertRealFolders(root, names.directory);
      admit(root.namespace);
      return pruneDamagedCopies(names);
    },
  };
}
