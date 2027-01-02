import { join } from 'node:path';
import {
  CORE_QUERY_DEFINITIONS,
  CORE_WORKSPACE_DRIFT_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { isValidId } from '../identifiers';
import type { CanopyJsonSourcePort } from '../script/canopy-json-port';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { worktreeCheckoutName } from '../w5/worktree-storage-keys';
import type { WorkspaceConfigNormalizer } from './workspace-config-normalizer';
import {
  computeWorkspaceDriftIssues,
  summarizeWorkspaceDrift,
} from './workspace-drift';
import { LEGACY_WORKTREE_CHECKOUTS_DIR } from './worktree-checkout-location';
import type {
  CoreWorkspaceReads,
  CoreWorkspaceReadsOptions,
} from './core-workspace-read-handlers';

export type { CoreWorkspaceReadsOptions } from './core-workspace-read-handlers';
export type { W5DaemonReadWork } from '../w5/daemon-read-model';

export const CORE_WORKSPACE_READ_OPERATIONS: readonly string[] = [
  'core.workspace.list',
  'core.workspace.get',
  'core.worktree.list',
  'core.worktree.get',
  'core.workspace.drift.summary.get',
  'core.workspace.task.get',
  'core.workspace.personalUpgrade.list',
  'core.workspace.adhocMultiRepoJoinOptions.list',
];

export interface CoreWorkspaceReadsLoader {
  readonly load: () => Promise<CoreWorkspaceReads>;
  readonly stop: () => Promise<void>;
}

export function createCoreWorkspaceReadsLoader(
  options: CoreWorkspaceReadsOptions,
): CoreWorkspaceReadsLoader {
  let reads: Promise<CoreWorkspaceReads> | undefined;
  let stopped = false;
  const load = (): Promise<CoreWorkspaceReads> => {
    reads ??= import('./core-workspace-read-handlers').then((loaded) => {
      const created = loaded.createCoreWorkspaceReads(options);
      if (stopped) created.stop();
      return created;
    });
    return reads;
  };
  return {
    load,
    stop: async (): Promise<void> => {
      stopped = true;
      if (reads) (await reads).stop();
    },
  };
}

export function createCoreWorkspaceReadModule(
  options: CoreWorkspaceReadsOptions,
  loader: CoreWorkspaceReadsLoader = createCoreWorkspaceReadsLoader(options),
): RuntimeModule {
  const { load } = loader;
  return defineRuntimeModule({
    name: 'core.workspace.reads',
    plane: 'core',
    services: [
      {
        name: 'core.workspace.reads',
        plane: 'core',
        stop: { 4: loader.stop },
      },
    ],
    definitions: {
      queries: {
        'core.workspace.list': CORE_QUERY_DEFINITIONS['core.workspace.list'],
        'core.workspace.get': CORE_QUERY_DEFINITIONS['core.workspace.get'],
        'core.worktree.list': CORE_QUERY_DEFINITIONS['core.worktree.list'],
        'core.worktree.get': CORE_QUERY_DEFINITIONS['core.worktree.get'],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.workspace.list': async (params, context) =>
          (await load()).handlers['core.workspace.list'](params, context),
        'core.workspace.get': async (params, context) =>
          (await load()).handlers['core.workspace.get'](params, context),
        'core.worktree.list': async (params, context) =>
          (await load()).handlers['core.worktree.list'](params, context),
        'core.worktree.get': async (params, context) =>
          (await load()).handlers['core.worktree.get'](params, context),
      },
      instructions: {},
      streams: {},
    },
  });
}

export interface CoreWorkspaceDriftReadOptions {
  readonly dataRoot: string;
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
  readonly canopyJson: Pick<CanopyJsonSourcePort, 'candidates' | 'read'>;
  readonly repoRoot: (configured: string) => Promise<string>;
  readonly productName: string;
}

export function createCoreWorkspaceDriftReadModule(
  options: CoreWorkspaceDriftReadOptions,
): RuntimeModule {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  }).manifest();
  const referenceRepoPath = async (configured: string): Promise<string> => {
    try {
      const resolved = await options.repoRoot(configured);
      return resolved.trim() ? resolved : configured;
    } catch {
      return configured;
    }
  };
  return defineRuntimeModule({
    name: 'core.workspace.drift',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_WORKSPACE_DRIFT_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.workspace.drift.summary.get': async ({
          workspaceId,
          worktreeId,
        }) => {
          if (!isValidId(workspaceId) || !isValidId(worktreeId))
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: `Invalid ${isValidId(workspaceId) ? 'worktreeId' : 'workspaceId'}: must be lowercase alphanumeric with hyphens`,
              retry: { kind: 'never' },
            });
          const { config } = options.normalizer.normalizeWorkspaceConfig(
            await manifests.read(workspaceId),
          );
          const checkoutRoot =
            config.worktreeCheckoutRoot ?? LEGACY_WORKTREE_CHECKOUTS_DIR;
          const report = await computeWorkspaceDriftIssues(
            config,
            workspaceId,
            worktreeId,
            {
              productName: options.productName,
              workspaceDir: (id) => join(workspacesRoot, id),
              worktreeRootDir: (id, worktree) =>
                join(
                  workspacesRoot,
                  id,
                  checkoutRoot,
                  worktreeCheckoutName(id, worktree),
                ),
              projectReferenceRepoPath: referenceRepoPath,
              workspaceReferenceRepoPath: referenceRepoPath,
              configFileCandidates: (dir) => options.canopyJson.candidates(dir),
              readConfigFile: (dir) => options.canopyJson.read(dir),
            },
          );
          return summarizeWorkspaceDrift(report);
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
