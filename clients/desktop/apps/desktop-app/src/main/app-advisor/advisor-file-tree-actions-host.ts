import {
  WORKER_FILESYSTEM_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  FileTreeMutationRequest,
  FileTreeMutationResponse,
} from '@canopy/desktop-shared/types';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { APP_ADVISOR_ENTRY_ROUTE } from '../canopy-runtime/daemon-entry-selection';
import { isSplitLocked } from '../services/split-lock-service';
import type { AdvisorFileTreeActionHost } from './advisor-file-tree-actions';

export function mainAdvisorFileTreeActionHost(options: {
  chatId: string;
}): AdvisorFileTreeActionHost {
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: `agent-action:${options.chatId}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'mcp',
    grants: [WORKER_FILESYSTEM_GRANTS.write],
  };
  return {
    isSplitLocked,
    mutate: (
      request: FileTreeMutationRequest,
    ): Promise<FileTreeMutationResponse> => {
      const dispatcher = getActiveDesktopRuntime();
      switch (request.operation) {
        case 'create-file':
        case 'create-directory':
          return dispatcher.createFileTreeEntryForLegacyIpc(
            request,
            { caller },
            APP_ADVISOR_ENTRY_ROUTE,
          );
        case 'copy':
        case 'move':
          return dispatcher.transferFileTreeEntryForLegacyIpc(
            request,
            { caller },
            APP_ADVISOR_ENTRY_ROUTE,
          );
        case 'delete':
          return dispatcher.deleteFileTreeEntryForLegacyIpc(
            request,
            { caller },
            APP_ADVISOR_ENTRY_ROUTE,
          );
      }
    },
  };
}
