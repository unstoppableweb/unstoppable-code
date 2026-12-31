import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { flushDirectorySync } from '@canopy/core-platform/directory-flush';
import {
  ensurePrivateLockDirectorySync,
  withOwnerLockFileSync,
} from '@canopy/core-platform/owner-lock-file';
import {
  createPipelineLocalMetadataFence,
  type DaemonPipelineDefinitionHostOptions,
  type DaemonPipelineDefinitionSourcesLoader,
} from '@canopy/core-runtime/node/pipeline/daemon';
import { isDaemonPipelineDefinitionOwner } from '@canopy/core-runtime/node/pipeline';
import {
  createPipelineDefinitionStore,
  createStoredPipelineDefinitionPort,
  createStoredPipelineDefinitionWriter,
} from '@canopy/core-runtime/node/pipeline/store';
import { createDaemonPipelineDefinitionStoreEnvironment } from '@canopy/core-runtime/node/pipeline/store/daemon';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { daemonBundledPipelinesDir } from './execution-hosts';
import { DAEMON_PIPELINE_LOCAL_METADATA_CODEC } from '@canopy/core-runtime/node/pipeline/store/daemon';
import { createDaemonPipelineLocalMetadataStore } from './pipeline-local-metadata';

export interface DaemonPipelineDefinitionComposition {
  readonly ownership: readonly StorageOwnershipRow[];
  readonly sources: DaemonPipelineDefinitionSourcesLoader;
  readonly localMetadata: NonNullable<
    DaemonPipelineDefinitionHostOptions['localMetadata']
  >;
  readonly localMetadataCodec: NonNullable<
    DaemonPipelineDefinitionHostOptions['localMetadataCodec']
  >;
}

export function productionPipelineDefinitions(options: {
  readonly dataRoot: string;
  readonly platform: PlatformOperatingSystem;
  readonly bundledPipelinesDir?: string;
  readonly warn?: (message: string, reason: string) => void;
}): DaemonPipelineDefinitionComposition {
  return {
    ownership: STORAGE_OWNERSHIP,
    localMetadata: createDaemonPipelineLocalMetadataStore(options.dataRoot),
    localMetadataCodec: DAEMON_PIPELINE_LOCAL_METADATA_CODEC,
    sources: () =>
      Promise.resolve().then(() => {
        ensureDefinitionsFolder(options.dataRoot);
        const store = createPipelineDefinitionStore(
          createDaemonPipelineDefinitionStoreEnvironment({
            dataRoot: options.dataRoot,
            bundledPipelinesDir:
              options.bundledPipelinesDir ?? daemonBundledPipelinesDir(),
            lock: { ensurePrivateLockDirectorySync, withOwnerLockFileSync },
            flushDirectorySync,
            platform: options.platform,
          }),
        );
        const reconciled = store.reconcileStoredPipelineIndex();
        if (!reconciled.ok)
          (options.warn ?? warnOnStderr)(
            'Pipeline index reconcile skipped.',
            reconciled.message,
          );
        if (
          isDaemonPipelineDefinitionOwner(options.platform, STORAGE_OWNERSHIP)
        ) {
          const claimed = store.claimStoredPipelineIndexVersion();
          if (!claimed.ok)
            (options.warn ?? warnOnStderr)(
              'Pipeline index format claim skipped.',
              claimed.message,
            );
        }
        return {
          ports: [createStoredPipelineDefinitionPort(store)],
          writer: createStoredPipelineDefinitionWriter(store),
          normalizeOptions: () => ({
            defaultShell: options.platform === 'win32' ? 'powershell' : 'bash',
          }),
          dataRoot: options.dataRoot,
          localMetadataFence: createPipelineLocalMetadataFence(store),
        };
      }),
  };
}

export function bundledPipelinesOverride(
  environment: Readonly<Record<string, string | undefined>>,
  developmentOrTestBuild: boolean,
  warn: (message: string, reason: string) => void = warnOnStderr,
): string | undefined {
  const folder = environment.CANOPY_BUNDLED_RESOURCES_DIR?.trim();
  if (!folder || !developmentOrTestBuild) return undefined;
  if (!isAbsolute(folder)) {
    warn('Bundled resources override ignored.', 'not an absolute path');
    return undefined;
  }
  return join(folder, 'pipelines');
}

function ensureDefinitionsFolder(dataRoot: string): void {
  const folder = join(dataRoot, 'pipelines');
  if (existsSync(folder)) return;
  mkdirSync(folder, { recursive: true });
  flushDirectorySync(dataRoot);
}

function warnOnStderr(message: string, reason: string): void {
  process.stderr.write(
    `${JSON.stringify({ level: 'warn', message, reason })}\n`,
  );
}
