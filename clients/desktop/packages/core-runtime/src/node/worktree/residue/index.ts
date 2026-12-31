import { CORE_WORKTREE_RESIDUE_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import type { ResidueConfinedFsSource } from './contained-fs';
import type { ResidueRowsSource } from './types';
export type { ResidueRowsSource } from './types';
export type {
  ResidueConfinedFs,
  ResidueConfinedFsSource,
  ResidueConfinedListing,
  ResidueConfinedRead,
} from './contained-fs';
export interface WorktreeResidueModuleOptions {
  dataRoot: string;
  platform: 'darwin' | 'linux' | 'win32' | null;
  rows: ResidueRowsSource;
  confinedFs?: ResidueConfinedFsSource;
}
export function createWorktreeResidueModule(
  options: WorktreeResidueModuleOptions,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.worktree.residue',
    plane: 'core',
    definitions: {
      queries: CORE_WORKTREE_RESIDUE_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.worktree.residue.get': async (params, context) => {
          const { getWorktreeResidue } = await import('./engine');
          return getWorktreeResidue(
            options,
            params,
            context.signal,
            context.metadata.deadlineAt,
          );
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
