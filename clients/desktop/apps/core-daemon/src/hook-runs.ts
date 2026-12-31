import type {
  PlatformExecutionProcessServices,
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import type { DaemonHookHostActions } from '@canopy/core-runtime/node/initiated-work/daemon-hook-queue';
import { createCoreInitiatedWorkHookRunModule } from '@canopy/core-runtime/node/initiated-work/daemon-hook-runs';
import type { ReferenceRepoRoot } from '@canopy/core-runtime/node/workspace/repo-shadow-baseline';
import {
  desktopSharedCanopyJsonSource,
  desktopSharedWorkspaceConfigNormalizer,
} from './canopy-json-source';
import type { DaemonExecutionAccounting } from './execution';
import { createDaemonScriptProcessRunnerHost } from './scripts';

/** `<BRAND>_*` environment prefixes, brand first then `CANOPY`. */
export function brandEnvPrefixesFor(brandId: string): readonly string[] {
  const normalized = brandId
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  if (!normalized || normalized === 'CANOPY') return ['CANOPY'];
  return [normalized, 'CANOPY'];
}

export interface DaemonHookRunsModuleOptions {
  readonly os: PlatformOperatingSystem;
  readonly brandId: string;
  readonly canonicalDataRoot: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly processes: PlatformExecutionProcessServices;
  readonly accounting?: DaemonExecutionAccounting;
  readonly repoRoot?: ReferenceRepoRoot;
  readonly envPrefixes?: readonly string[];
  /** The owner's chat and workflow launches (CAN-9913 H1). */
  readonly hostActions?: DaemonHookHostActions;
}

/**
 * `core.initiatedWork.hookRun.*` over the daemon's own supervised execution
 * processes and data root (CAN-3166). Hook command actions run as daemon child
 * processes and stream live output over `core.initiatedWork.hookRun.events`.
 */
export function createDaemonHookRunsModule(
  options: DaemonHookRunsModuleOptions,
): RuntimeModule {
  const processHost = createDaemonScriptProcessRunnerHost({
    os: options.os,
    environment: options.environment,
    processes: options.processes,
    ...(options.accounting && { accounting: options.accounting }),
  });
  return createCoreInitiatedWorkHookRunModule({
    dataRoot: options.canonicalDataRoot,
    canopyJson: desktopSharedCanopyJsonSource,
    normalizer: desktopSharedWorkspaceConfigNormalizer,
    processHost,
    environment: options.environment,
    envPrefixes: options.envPrefixes ?? brandEnvPrefixesFor(options.brandId),
    ...(options.repoRoot && { repoRoot: options.repoRoot }),
    ...(options.hostActions && { hostActions: options.hostActions }),
    onProcessShutdown: () => options.processes.shutdown(),
  });
}
