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

/*
 * The daemon's workspace and worktree list and get (CAN-8350). The read
 * model and projection load on the first query, so none of it enters the
 * daemon's startup import graph, and nothing captures before a query.
 */

export type { CoreWorkspaceReadsOptions } from './core-workspace-read-handlers';
export type { W5DaemonReadWork } from '../w5/daemon-read-model';

export const CORE_WORKSPACE_READ_OPERATIONS: readonly string[] = [
  'core.workspace.list',
  'core.workspace.get',
  'core.worktree.list',
  'core.worktree.get',
  // CAN-9910: lease-bound like the reads above; its own module, below.
  'core.workspace.drift.summary.get',
  // CAN-9912: lease-bound workspace reads, own modules.
  'core.workspace.personalUpgrade.list',
  'core.workspace.adhocMultiRepoJoinOptions.list',
];

/** The read model and projection, loaded once on first use and shared. */
export interface CoreWorkspaceReadsLoader {
  readonly load: () => Promise<CoreWorkspaceReads>;
  /** Teardown: stops the reads if they loaded, and any that load later. */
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
      // A query that loaded it during teardown leaves nothing running.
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
        // Before the W5 host stops (phase 7): no refill outlives its worker.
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

/** What `core.workspace.drift.summary.get` reads with (CAN-9910). */
export interface CoreWorkspaceDriftReadOptions {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  /** The manifest normalizer Electron main reads with. */
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
  readonly canopyJson: Pick<CanopyJsonSourcePort, 'candidates' | 'read'>;
  /** The reference checkout of a configured path; may throw. */
  readonly repoRoot: (configured: string) => Promise<string>;
  /** The product name drift issue messages use. */
  readonly productName: string;
}

/**
 * The daemon's `core.workspace.drift.summary.get` (CAN-9910): a worktree's
 * drift counts, computed by the shared pure check over the W5 manifest image
 * and the worktree's root config file. It writes nothing and fetches nothing.
 */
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
          // Both ids name directories; refuse any outside the id charset.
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
