import type {
  CanopyCallerDescriptor,
  CoworkFolderStatus,
  CoworkUnstartedSend,
} from '@canopy/protocol/canopy-core';
import { readCoworkFolderCheckInDaemon } from '../lib/daemon-workspace-read-route';
import { rollbackCoworkSendInDaemon } from './daemon-cowork-rollback-route';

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
    'core.workspace.cowork.folder.check': (params) =>
      readCoworkFolderCheckInDaemon(params),
    'core.workspace.cowork.send.rollback': (params) =>
      rollbackCoworkSendInDaemon(params),
  };
}
