import type {
  PlatformExecutionProcessServices,
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import type { DaemonHookHostActions } from '@canopy/core-runtime/node/initiated-work/daemon-hook-queue';
import {
  createCoreInitiatedWorkHookRunModule,
  createDaemonHookRunsService,
  type DaemonHookRunsOptions,
  type DaemonHookRunsService,
} from '@canopy/core-runtime/node/initiated-work/daemon-hook-runs';
import type { ReferenceRepoRoot } from '@canopy/core-runtime/node/workspace/repo-shadow-baseline';
import {
  desktopSharedCanopyJsonSource,
  desktopSharedWorkspaceConfigNormalizer,
} from './canopy-json-source';
import type { DaemonExecutionAccounting } from './execution';
import { createDaemonScriptProcessRunnerHost } from './scripts';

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
  readonly hostActions?: DaemonHookHostActions;
  readonly onStop?: DaemonHookRunsOptions['onStop'];
  readonly onShutdown?: DaemonHookRunsOptions['onShutdown'];
}

export interface DaemonHookRuns {
  readonly module: RuntimeModule;
  readonly service: DaemonHookRunsService;
}

export function createDaemonHookRuns(
  options: DaemonHookRunsModuleOptions,
): DaemonHookRuns {
  const processHost = createDaemonScriptProcessRunnerHost({
    os: options.os,
    environment: options.environment,
    processes: options.processes,
    ...(options.accounting && { accounting: options.accounting }),
  });
  const runs: DaemonHookRunsOptions = {
    dataRoot: options.canonicalDataRoot,
    canopyJson: desktopSharedCanopyJsonSource,
    normalizer: desktopSharedWorkspaceConfigNormalizer,
    processHost,
    environment: options.environment,
    envPrefixes: options.envPrefixes ?? brandEnvPrefixesFor(options.brandId),
    ...(options.repoRoot && { repoRoot: options.repoRoot }),
    ...(options.hostActions && { hostActions: options.hostActions }),
    ...(options.onStop && { onStop: options.onStop }),
    ...(options.onShutdown && { onShutdown: options.onShutdown }),
    onProcessShutdown: () => options.processes.shutdown(),
  };
  const service = createDaemonHookRunsService(runs);
  return {
    module: createCoreInitiatedWorkHookRunModule(runs, service),
    service,
  };
}
