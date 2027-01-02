import { CORE_WORKSPACE_IMPORT_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  CORE_WORKSPACE_IMPORT_REFUSAL_OPERATIONS,
  createCoreWorkspaceImportRefusalHandler,
} from './lifecycle-commands';

export const CORE_WORKSPACE_IMPORT_REFUSAL_DAEMON_OPERATIONS: readonly string[] =
  CORE_WORKSPACE_IMPORT_REFUSAL_OPERATIONS;

const IMPORT = 'core.workspace.import';

export interface CoreWorkspaceImportRefusalModuleOptions {
  readonly authorityId: string;
}

export function createCoreWorkspaceImportRefusalModule(
  options: CoreWorkspaceImportRefusalModuleOptions,
): RuntimeModule {
  const handler = createCoreWorkspaceImportRefusalHandler({
    authorityId: options.authorityId,
    admitDaemonDesktopPeer: true,
  });
  return defineRuntimeModule({
    name: 'core.workspace.import',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        [IMPORT]: CORE_WORKSPACE_IMPORT_INSTRUCTION_DEFINITIONS[IMPORT],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [IMPORT]: handler,
      },
      streams: {},
    },
  });
}
