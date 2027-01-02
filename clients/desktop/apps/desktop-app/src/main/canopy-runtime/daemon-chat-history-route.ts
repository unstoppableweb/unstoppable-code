import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  ChatHistoryMigration,
  ChatHistorySelection,
  ChatHistoryWorkspace,
} from '@canopy/protocol/canopy-core';
import { sendChatStorageInstruction } from './daemon-chat-bundle-route';
import { daemonOnly, resolveDaemonChatRoute } from './daemon-chat-session';

export const DAEMON_CHAT_HISTORY_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function send<Result>(
  operation: string,
  dispatch: Parameters<typeof sendChatStorageInstruction<Result>>[1],
): Promise<Result> {
  if (
    resolveDaemonChatRoute(DAEMON_CHAT_HISTORY_WRITE_PLATFORMS)() !== 'daemon'
  )
    return Promise.reject(daemonOnly(operation));
  return sendChatStorageInstruction(operation, dispatch);
}

export function isChatWriterRefusal(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'unavailable' &&
    error.payload.retry.kind === 'after_refresh'
  );
}

export async function scaffoldChatHistoryOnDaemon(
  params: ChatHistoryWorkspace,
  signal?: AbortSignal,
): Promise<void> {
  await send('core.chat.history.scaffold', (client, idempotencyKey) => {
    signal?.throwIfAborted();
    return client.instruction('core.chat.history.scaffold', params, {
      metadata: { idempotencyKey },
      ...(signal && { signal }),
    });
  });
}

export function pruneChatHistoryOnDaemon(
  params: ChatHistoryWorkspace,
): Promise<{ removed: number }> {
  return send('core.chat.history.prune', (client, idempotencyKey) =>
    client.instruction('core.chat.history.prune', params, {
      metadata: { idempotencyKey },
    }),
  );
}

export function migrateChatHistoryOnDaemon(
  params: ChatHistoryMigration,
): Promise<{ complete: boolean }> {
  return send('core.chat.history.migrate', (client, idempotencyKey) =>
    client.instruction('core.chat.history.migrate', params, {
      metadata: { idempotencyKey },
    }),
  );
}

export async function pruneChatHistorySelectionsOnDaemon(
  params: ChatHistorySelection,
): Promise<void> {
  await send('core.chat.history.selections.prune', (client, idempotencyKey) =>
    client.instruction('core.chat.history.selections.prune', params, {
      metadata: { idempotencyKey },
    }),
  );
}
