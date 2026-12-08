import { CORE_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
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
