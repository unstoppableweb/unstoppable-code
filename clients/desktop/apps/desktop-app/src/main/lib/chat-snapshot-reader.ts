import type {
  CanopyCallerDescriptor,
  CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
// CAN-9199: desktopChatReader lives beside the authority id so that
// desktop-runtime's own modules never load this reader, whose runtime access
// binding must stay the one its lazy callers resolve.
export { desktopChatReader } from '../canopy-runtime/desktop-runtime-identity';

type ChatSnapshot = CanopyQueryResult<'core.chat.snapshot.get'>;

/**
 * One scope's committed chat snapshot through `core.chat.snapshot.get`, so
 * the read follows the dispatcher's route instead of the in-process service.
 */
export function readChatSnapshot(
  scope: { readonly projectId: string; readonly worktreeId: string },
  caller: CanopyCallerDescriptor,
  chatId?: string,
): Promise<ChatSnapshot> {
  return getDesktopCanopyRuntime().query(
    'core.chat.snapshot.get',
    {
      scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
      ...(chatId === undefined ? {} : { chatId }),
    },
    { caller },
  );
}

/**
 * One chat's tab row with its stored title (not the custom title) and
 * read-only flag, in the `{ tabs }` shape the compatibility reader returned.
 */
export async function readChatTabRow(
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  caller: CanopyCallerDescriptor,
): Promise<{
  tabs: Array<{ id: string; title: string; readOnly?: boolean }>;
}> {
  const snapshot = await readChatSnapshot(scope, caller, chatId);
  return {
    tabs: snapshot.tabs.items.map((item) => ({
      id: item.chatId,
      title: item.storedTitle ?? item.title,
      ...(item.readOnly === undefined ? {} : { readOnly: item.readOnly }),
    })),
  };
}
