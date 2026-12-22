import { CORE_WORKSPACE_IMPORT_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  CORE_WORKSPACE_IMPORT_REFUSAL_OPERATIONS,
  createCoreWorkspaceImportRefusalHandler,
} from './lifecycle-commands';

/*
 * `core.workspace.import` on core-daemon (CAN-9912). No desktop host serves
 * any wire import form yet (selection mint/redeem, named remote clone, and
 * provider project import are all unserved per CAN-5551 A5). Main's dispatcher
 * answered wire calls in process with the typed refusals the page documents;
 * the daemon now answers the launching desktop's authenticated leased peer
 * (`local-user` with desktop peer proof and a live desktop lease) with the
 * same handler, so authority admission, codes, and messages stay byte-identical
 * while ordinary daemon peers, unleased connections, windows, and Portal
 * sessions stay refused `permission_denied`. Nothing is read or written, so it
 * takes no fence or key reservation.
 */

export const CORE_WORKSPACE_IMPORT_REFUSAL_DAEMON_OPERATIONS: readonly string[] =
  CORE_WORKSPACE_IMPORT_REFUSAL_OPERATIONS;

const IMPORT = 'core.workspace.import';

export interface CoreWorkspaceImportRefusalModuleOptions {
  readonly authorityId: string;
}

/** `core.workspace.import`, refused on wire calls as on the desktop host. */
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
