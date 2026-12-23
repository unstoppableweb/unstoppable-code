import type {
  CanopyCallerDescriptor,
  CoworkFolderStatus,
  CoworkUnstartedSend,
} from '@canopy/protocol/canopy-core';
import { readCoworkFolderCheckInDaemon } from '../lib/daemon-workspace-read-route';
import { rollbackCoworkSendInDaemon } from './daemon-cowork-rollback-route';

/**
 * Both the folder check and unstarted-send rollback are core-daemon's
 * (CAN-9912 L6, stacked on CAN-6995): main forwards each on its own session
 * and never answers or writes either in process.
 */
export function createCoworkFolderAdapter(): {
  'core.workspace.cowork.folder.check': (
    params: { workspaceId: string },
    context?: { readonly caller?: CanopyCallerDescriptor },
  ) => Promise<CoworkFolderStatus>;
  'core.workspace.cowork.send.rollback': (
    params: CoworkUnstartedSend,
  ) => Promise<void>;
} {
  return {
    'core.workspace.cowork.folder.check': (params, context) =>
      readCoworkFolderCheckInDaemon(params, context?.caller),
    'core.workspace.cowork.send.rollback': (params) =>
      rollbackCoworkSendInDaemon(params),
  };
}
