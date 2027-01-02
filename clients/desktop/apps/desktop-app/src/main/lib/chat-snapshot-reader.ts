import type {
  CanopyCallerDescriptor,
  CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
export { desktopChatReader } from '../canopy-runtime/desktop-runtime-identity';

type ChatSnapshot = CanopyQueryResult<'core.chat.snapshot.get'>;

export function readChatSnapshot(
  scope: { readonly projectId: string; readonly worktreeId: string },
  caller: CanopyCallerDescriptor,
  chatId?: string,
  signal?: AbortSignal,
): Promise<ChatSnapshot> {
  return getDesktopCanopyRuntime().query(
    'core.chat.snapshot.get',
    {
      scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
      ...(chatId === undefined ? {} : { chatId }),
    },
    { caller, ...(signal === undefined ? {} : { signal }) },
  );
}

export async function readChatTabRow(
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  caller: CanopyCallerDescriptor,
  signal?: AbortSignal,
): Promise<{
  tabs: Array<{ id: string; title: string; readOnly?: boolean }>;
}> {
  const snapshot = await readChatSnapshot(scope, caller, chatId, signal);
  return {
    tabs: snapshot.tabs.items.map((item) => ({
      id: item.chatId,
      title: item.storedTitle ?? item.title,
      ...(item.readOnly === undefined ? {} : { readOnly: item.readOnly }),
    })),
  };
}
