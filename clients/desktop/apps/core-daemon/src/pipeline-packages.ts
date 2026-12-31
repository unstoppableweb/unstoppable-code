import {
  flushDirectory,
  flushDirectorySync,
} from '@canopy/core-platform/directory-flush';
import {
  ensurePrivateLockDirectory,
  ensurePrivateLockDirectorySync,
  withOwnerLockFile,
  withOwnerLockFileSync,
} from '@canopy/core-platform/owner-lock-file';
import {
  createPipelineDefinitionStore,
  type PipelineDefinitionStore,
} from '@canopy/core-runtime/node/pipeline/store';
import { daemonBundledPipelinesDir } from './execution-hosts';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { findExecutableOnPath } from '@canopy/core-platform/windows-shells';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  STORAGE_OWNERSHIP,
  assertDaemonStorageWriteAllowed,
} from '@canopy/core-runtime/storage';
import {
  createDaemonPipelineDefinitionStoreEnvironment,
  createCorePipelinePackageInstallWriteHandlers,
  createPipelinePackageInstallWriter,
  type PipelinePackageInstallWriter,
} from '@canopy/core-runtime/node/pipeline/store/daemon';
import { createCorePipelinePackageDismissalHandlers } from '@canopy/core-runtime/node/pipeline/package-dismissals/commands';
import {
  createCorePipelinePackageInstallHandlers,
  pipelinePackageInstallStorePath,
} from '@canopy/core-runtime/node/pipeline/package-installs/read';
import {
  createCorePipelinePackageReadinessHandlers,
  type PackageRequirementAvailability,
} from '@canopy/core-runtime/node/pipeline/package-readiness/read';
import {
  PIPELINE_PACKAGE_GRANTS,
  PIPELINE_PACKAGE_INSTRUCTION_DEFINITIONS,
  PIPELINE_PACKAGE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { PipelinePackageEnvironmentRequirement } from '@canopy/protocol/pipelines';

/*
 * Daemon module for pipeline package installs, readiness, and dismissals
 * (CAN-9910 S6).
 * - `core.pipeline.package.dismissal.{list,set}`: daemon is the sole writer of
 *   `<data>/pipeline-package-dismissals.json`.
 * - `core.pipeline.package.readiness.review`: pre-install template review over device observations.
 * - `core.pipeline.package.installs.list` and `.readiness.get`: read-only views
 *   over `<data>/pipeline-package-installs.json`, `<data>/pipelines/`, and
 *   `<data>/pipeline-packages/v1/packages/`.
 * - `core.pipeline.packageInstalls.{upsert,remove,insertIfAbsent,
 *   repinLocalContent,restore,releasePackage}` run on core-daemon, the only
 *   writer of the install ledger and its lock.
 */

export const CORE_PIPELINE_PACKAGE_CALLER_GRANTS = [
  PIPELINE_PACKAGE_GRANTS.read,
  PIPELINE_PACKAGE_GRANTS.write,
] as const;

export interface DaemonPipelinePackagesOptions {
  readonly dataRoot: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly warn?: (message: string) => void;
  /** Shared package-install writer instance (CAN-9911 L5); one is made otherwise. */
  readonly installWriter?: PipelinePackageInstallWriter;
}

/**
 * The daemon's single `<data>/pipeline-package-installs.json` writer and lock.
 * Shared by `core.pipeline.packageInstalls.*` and Collection package installs.
 */
export function createDaemonPipelinePackageInstallWriter(
  dataRoot: string,
): PipelinePackageInstallWriter {
  return createPipelinePackageInstallWriter({
    storePath: pipelinePackageInstallStorePath(dataRoot),
    lock: { ensurePrivateLockDirectory, withOwnerLockFile },
    flushDirectory,
    admitLock: () =>
      assertDaemonStorageWriteAllowed(
        'pipeline_package_install_locks',
        STORAGE_OWNERSHIP,
        hostOperatingSystem(),
      ),
    admitWrite: () =>
      assertDaemonStorageWriteAllowed(
        'pipeline_package_installs',
        STORAGE_OWNERSHIP,
        hostOperatingSystem(),
      ),
  });
}

const UNKNOWN_REQUIREMENT: PackageRequirementAvailability = {
  status: 'unknown',
  detail: 'Availability could not be verified automatically.',
};

/** Canonical definition lookup, with every write port refused by this composition. */
function readStoredPipelineTextReadOnly(
  store: PipelineDefinitionStore,
  pipelineId: string,
): string | null {
  try {
    const document = store.inspectStoredPipelineDocument(pipelineId);
    if (document.kind === 'unreadable') {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The stored pipeline definition could not be read.',
        retry: { kind: 'after_refresh', resource: 'pipeline-definitions' },
      });
    }
    return document.kind === 'stored' || document.kind === 'unlisted'
      ? document.rawContent
      : null;
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message: 'The pipeline definition index could not be read.',
        retry: { kind: 'after_refresh', resource: 'pipeline-definitions' },
      },
      error,
    );
  }
}

export function probeRequirementInDaemon(
  requirement: PipelinePackageEnvironmentRequirement,
  env: Readonly<Record<string, string | undefined>>,
): Promise<PackageRequirementAvailability> {
  if (
    (requirement.kind === 'runtime' && requirement.displayName !== 'ollama') ||
    requirement.kind === 'command'
  ) {
    const executable = requirement.displayName;
    if (!/^[A-Za-z0-9._+-]+$/.test(executable)) {
      return Promise.resolve({
        status: 'missing',
        detail: 'Executable probe is invalid.',
      });
    }
    const pathExt = env.PATHEXT ?? env.PathExt;
    const found = findExecutableOnPath(executable, {
      os: hostOperatingSystem(),
      pathEnv: env.PATH ?? env.Path ?? '',
      ...(pathExt !== undefined ? { pathExt } : {}),
    });
    return Promise.resolve(
      found
        ? { status: 'available', detail: 'Executable is installed.' }
        : { status: 'missing', detail: 'Executable is not installed.' },
    );
  }
  return Promise.resolve(UNKNOWN_REQUIREMENT);
}

export function createDaemonPipelinePackagesModule(
  options: DaemonPipelinePackagesOptions,
): RuntimeModule {
  const refuseDefinitionWrite = (): never => {
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: 'Pipeline package readiness cannot write pipeline definitions.',
      retry: { kind: 'never' },
    });
  };
  const definitions = createPipelineDefinitionStore({
    ...createDaemonPipelineDefinitionStoreEnvironment({
      dataRoot: options.dataRoot,
      bundledPipelinesDir: daemonBundledPipelinesDir(),
      lock: { ensurePrivateLockDirectorySync, withOwnerLockFileSync },
      flushDirectorySync,
      platform: hostOperatingSystem(),
    }),
    withWriterLock: refuseDefinitionWrite,
    installUserFile: refuseDefinitionWrite,
    removeUserFile: refuseDefinitionWrite,
    flushUserDirectory: refuseDefinitionWrite,
    ensureUserDirectory: refuseDefinitionWrite,
    pruneDamagedIndexCopies: refuseDefinitionWrite,
  });
  const env = options.environment ?? process.env;
  const dismissalHandlers = createCorePipelinePackageDismissalHandlers({
    dataRoot: options.dataRoot,
    ...(options.warn ? { warn: options.warn } : {}),
  });
  const installHandlers = createCorePipelinePackageInstallHandlers({
    dataRoot: options.dataRoot,
  });
  const installWriteHandlers = createCorePipelinePackageInstallWriteHandlers(
    options.installWriter ??
      createDaemonPipelinePackageInstallWriter(options.dataRoot),
  );
  const readinessHandlers = createCorePipelinePackageReadinessHandlers({
    dataRoot: options.dataRoot,
    readStoredPipelineText: (pipelineId) =>
      readStoredPipelineTextReadOnly(definitions, pipelineId),
    probeRequirement: (requirement) =>
      probeRequirementInDaemon(requirement, env),
  });

  return defineRuntimeModule({
    name: 'core.pipeline.packages',
    plane: 'core',
    definitions: {
      queries: PIPELINE_PACKAGE_QUERY_DEFINITIONS,
      instructions: PIPELINE_PACKAGE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        ...installHandlers,
        ...readinessHandlers,
        'core.pipeline.package.dismissal.list':
          dismissalHandlers['core.pipeline.package.dismissal.list'],
      },
      instructions: {
        'core.pipeline.package.dismissal.set':
          dismissalHandlers['core.pipeline.package.dismissal.set'],
        ...installWriteHandlers,
      },
      streams: {},
    },
  });
}
