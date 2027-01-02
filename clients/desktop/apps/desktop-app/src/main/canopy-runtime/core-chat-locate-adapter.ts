import {
  locateBotChatOnDaemon,
  routesBotChatRead,
} from './daemon-chat-archive-route';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import type {
  CanopyQueryHandlerMap,
  CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import { type CanopyHandlerContext } from '@canopy/core-runtime';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

export interface CoreChatLocateHost {
  workEntryWorkspace(workspaceId: string): string | null;
  locate(
    workspaceId: string,
    chatId: string,
  ): Promise<{ entryId: string | null; archivedInEntryId: string | null }>;
}

export function createDesktopChatLocateHost(): CoreChatLocateHost {
  return {
    workEntryWorkspace: (workspaceId) => {
      if (isBotProjectId(workspaceId)) return workspaceId;
      const resolved = resolveCoworkWorkspaceId(workspaceId);
      return isCoworkWorkspace(resolved) ? resolved : null;
    },
    locate: async (workspaceId, chatId) => {
      const { readWorkEntriesFileStrict } =
        await import('../lib/cowork-work-entries');
      const { findWorkEntryForChat } =
        await import('../lib/work-entry-chat-owner');
      await readWorkEntriesFileStrict(workspaceId);
      return findWorkEntryForChat(workspaceId, chatId);
    },
  };
}

export function createCoreChatLocateAdapter(
  host: CoreChatLocateHost = createDesktopChatLocateHost(),
): Pick<CanopyQueryHandlerMap<CanopyHandlerContext>, 'core.chat.locate'> {
  return {
    'core.chat.locate': async (
      params,
      context,
    ): Promise<CanopyQueryResult<'core.chat.locate'>> => {
      if (
        params.scope.targetId !== undefined ||
        (params.scope.authorityId !== undefined &&
          params.scope.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID)
      ) {
        throw canopyCapabilityUnavailableError(
          'The selected chat authority or target is unavailable.',
        );
      }
      const workspaceId = host.workEntryWorkspace(params.scope.workspaceId);
      if (workspaceId === null) {
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'Chats in this workspace are found by their worktree.',
          retry: { kind: 'never' },
        });
      }
      if (
        ((context.caller.clientInstanceId ===
          'desktop-main-work-entries-local' &&
          context.caller.principalId === 'local-desktop-user' &&
          context.caller.interfaceKind === 'desktop' &&
          context.caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID) ||
          isDaemonRoutableCaller(context.caller)) &&
        routesBotChatRead(workspaceId)
      ) {
        const scope = { ...params.scope };
        delete scope.authorityId;
        return locateBotChatOnDaemon({ ...params, scope });
      }
      let located: { entryId: string | null; archivedInEntryId: string | null };
      try {
        located = await host.locate(workspaceId, params.chatId);
      } catch (error) {
        throw new CanopyOperationError(
          {
            kind: 'unavailable',
            code: 'core.chat.locate.unavailable',
            message: 'Work Entries cannot be read right now.',
            retry: { kind: 'same_request', delayMs: 1000 },
          },
          error,
        );
      }
      return {
        worktreeId: located.entryId,
        archivedInWorktreeId: located.archivedInEntryId,
      };
    },
  };
}
