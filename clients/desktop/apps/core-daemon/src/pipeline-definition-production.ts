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

/** What the daemon's definitions compose from: its rows and sources. */
export interface DaemonPipelineDefinitionComposition {
  readonly ownership: readonly StorageOwnershipRow[];
  readonly sources: DaemonPipelineDefinitionSourcesLoader;
  /**
   * The local metadata file (CAN-9910 O3a): a deleted user definition takes
   * its entry with it, and the owner reads and writes entries here.
   */
  readonly localMetadata: NonNullable<
    DaemonPipelineDefinitionHostOptions['localMetadata']
  >;
  readonly localMetadataCodec: NonNullable<
    DaemonPipelineDefinitionHostOptions['localMetadataCodec']
  >;
}

/**
 * The production composition of `core.pipeline.definition.*` (CAN-7522): the
 * compiled ownership rows and the bundled and user sources over the daemon's
 * own data root. The compiled rows name the daemon the definitions' only
 * writer on macOS, Linux and Windows (CAN-7524, CAN-9910). Its writes claim
 * the daemon under the compiled rows, never rows a caller passes. The store
 * is built on the first call.
 */
export function productionPipelineDefinitions(options: {
  /** The canonical data root the daemon checked at startup. */
  readonly dataRoot: string;
  /** The daemon's own OS, which its writes claim (CAN-7524). */
  readonly platform: PlatformOperatingSystem;
  /** The bundled definitions folder; the one staged beside the daemon by default. */
  readonly bundledPipelinesDir?: string;
  /** Where a skipped index reconcile is reported; one JSON line on stderr by default. */
  readonly warn?: (message: string, reason: string) => void;
}): DaemonPipelineDefinitionComposition {
  return {
    ownership: STORAGE_OWNERSHIP,
    localMetadata: createDaemonPipelineLocalMetadataStore(options.dataRoot),
    localMetadataCodec: DAEMON_PIPELINE_LOCAL_METADATA_CODEC,
    sources: () =>
      Promise.resolve().then(() => {
        // The definitions folder is the daemon's to create, so files kept
        // in it by others, such as the share links, need only find it.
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
        // Electron main reconciled the index with the documents at startup
        // while it owned the folder; the daemon does it on its first load.
        const reconciled = store.reconcileStoredPipelineIndex();
        if (!reconciled.ok)
          (options.warn ?? warnOnStderr)(
            'Pipeline index reconcile skipped.',
            reconciled.message,
          );
        // The index takes the daemon's format before anything else writes,
        // so an older CLI or app still on this machine reads the workflows
        // but won't write them (CAN-9910). Every daemon write stamps it too,
        // so a claim that fails here is made by the daemon's first write.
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
          // Validates as main did, with the platform's default shell
          // (CAN-9910): PowerShell on Windows, bash elsewhere.
          normalizeOptions: () => ({
            defaultShell: options.platform === 'win32' ? 'powershell' : 'bash',
          }),
          dataRoot: options.dataRoot,
          localMetadataFence: createPipelineLocalMetadataFence(store),
        };
      }),
  };
}

/**
 * A dev or test launch's bundled definitions, from the absolute folder its
 * launcher names, as the data root's override is (CAN-7524). Packaged builds
 * always read the copy staged beside the daemon; a relative folder is
 * ignored with a warning.
 */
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

/** Creates `<data>/pipelines` and makes its entry in the data root durable. */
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
