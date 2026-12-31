import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { CanopyQueryResult } from '@canopy/protocol/canopy-core';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { desktopChatReader } from '../canopy-runtime/desktop-runtime-identity';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import { readChatArchivesFile } from './chat-archives';
import { logMainProcessWarn } from './main-process-logging';

type ChatSnapshot = CanopyQueryResult<'core.chat.snapshot.get'>;

const REUSE_CHAT_READER = desktopChatReader('work-entry-reuse');

const BUSY: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

export const WORK_ENTRY_REUSE_DEADLINE = { ms: 2_000 };

let askAgainAt = 0;

function holdsNoUsedChat(snapshot: ChatSnapshot): boolean {
  return (
    snapshot.archives.length === 0 &&
    snapshot.tabs.items.every((tab) => {
      if (tab.kind === 'file') return true;
      const runtime = snapshot.runtimeByChatId[tab.chatId];
      return (
        tab.facts?.messageCount === 0 &&
        !runtime?.queuedMessageIds.length &&
        !(runtime && BUSY.has(runtime.status))
      );
    })
  );
}

async function readSnapshotInTime(
  workspaceId: string,
  worktreeId: string,
): Promise<ChatSnapshot> {
  if (Date.now() < askAgainAt)
    throw new Error('core-daemon just missed this read deadline');
  const { ms } = WORK_ENTRY_REUSE_DEADLINE;
  const deadlineAt = new Date(Date.now() + ms).toISOString();
  const signal = AbortSignal.timeout(ms);
  const read = getDesktopCanopyRuntime().query(
    'core.chat.snapshot.get',
    { scope: { workspaceId, worktreeId } },
    { caller: REUSE_CHAT_READER, signal, metadata: { deadlineAt } },
  );
  const expired = new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      'abort',
      () => reject(new Error('core-daemon missed the read deadline')),
      { once: true },
    );
  });
  try {
    return await Promise.race([read, expired]);
  } catch (error) {
    if (
      signal.aborted ||
      (error instanceof CanopyOperationError &&
        error.payload.kind === 'deadline_exceeded')
    )
      askAgainAt = Date.now() + ms;
    throw error;
  }
}

export async function workEntryChatsUnused(
  workspaceId: string,
  entryId: string,
): Promise<boolean> {
  if (isChatStateConstructionAdmitted())
    return (
      (await readChatArchivesFile(workspaceId, entryId)).archived.length === 0
    );
  try {
    return holdsNoUsedChat(await readSnapshotInTime(workspaceId, entryId));
  } catch (error) {
    logMainProcessWarn('Skipped a Work Entry whose chats could not be read', {
      workspaceId,
      entryId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
