import { mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pruneDamagedCopiesSync } from '../../damaged-copies';
import { ownerFlipRecordFile } from '../../storage-records';
import type { StorageHostPlatform } from '../../../storage';
import { createDurableAtomicInstall } from './atomic-install';
import type {
  PipelineDefinitionStoreEnvironment,
  StoredPipelineLock,
} from './definitions-store';

export const DAEMON_PIPELINE_DEFINITION_STORE_MODULE =
  'packages/core-runtime/src/node/pipeline/store/definitions-store.ts';

export interface DaemonPipelineDefinitionStoreEnvironmentOptions {
  readonly dataRoot: string;
  readonly bundledPipelinesDir: string;
  readonly lock: StoredPipelineLock;
  readonly flushDirectorySync: (directory: string) => void;
  readonly platform: StorageHostPlatform;
}

export function createDaemonPipelineDefinitionStoreEnvironment(
  options: DaemonPipelineDefinitionStoreEnvironmentOptions,
): PipelineDefinitionStoreEnvironment {
  const userDir = (): string => join(options.dataRoot, 'pipelines');
  const install = createDurableAtomicInstall(options.flushDirectorySync);
  return {
    userPipelinesDir: userDir,
    userPipelineIndexPath: () => join(userDir(), 'index.json'),
    bundledPipelinesDir: () => options.bundledPipelinesDir,
    withWriterLock: (operation, lockOptions) => {
      const directory = join(options.dataRoot, 'locks', 'pipeline-definitions');
      options.lock.ensurePrivateLockDirectorySync(directory);
      return options.lock.withOwnerLockFileSync(
        join(directory, 'writer.lock'),
        operation,
        lockOptions,
      );
    },
    installUserFile: (fileName, data, claim) => {
      install(join(userDir(), fileName), data, claim);
    },
    removeUserFile: (fileName) => {
      unlinkSync(join(userDir(), fileName));
    },
    flushUserDirectory: () => {
      options.flushDirectorySync(userDir());
    },
    ensureUserDirectory: () => {
      try {
        mkdirSync(userDir(), { recursive: true });
        return true;
      } catch {
        return false;
      }
    },
    pruneDamagedIndexCopies: () => {
      pruneDamagedCopiesSync(join(userDir(), 'index.json'));
    },
    defaultWriter: () => 'daemon',
    claimsIndexVersion: true,
    defaultPlatform: () => options.platform,
    writerModule: DAEMON_PIPELINE_DEFINITION_STORE_MODULE,
    ownerFlipRecordPath: () =>
      ownerFlipRecordFile(options.dataRoot, 'pipeline_definitions'),
  };
}
