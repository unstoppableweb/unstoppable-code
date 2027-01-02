import { TRANSCRIPT_PAGE_SIZE } from '@canopy/agent-transcript/transcript-storage';
import type { PersistedChatMessage } from '@canopy/desktop-shared/types';
import { daemonTranscriptPage } from './daemon-chat-view';
import { runAgentHostRead } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CanopyQueryParams,
  ChatHistoryZipParams,
  ChatHistoryZipResult,
  ChatHistoryRecord,
  ChatHistoryRecordsParams,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  COWORK_HOME_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { daemonSession } from './daemon-chat-route';
import {
  daemonOnly,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';

export const DAEMON_CHAT_HISTORY_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function historyScope(
  projectId: string,
): ChatHistoryRecordsParams['scope'] {
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  return {
    workspaceId,
    worktreeId:
      workspaceId === APP_ADVISOR_PROJECT_ID
        ? APP_ADVISOR_WORKTREE_ID
        : COWORK_HOME_WORKTREE_ID,
  };
}

export async function readOnChatDaemon<T>(
  operation: string,
  send: (client: Awaited<ReturnType<typeof daemonSession>>) => Promise<T>,
  isAllowed?: () => boolean,
): Promise<T> {
  if (resolveDaemonChatRoute(DAEMON_CHAT_HISTORY_READ_PLATFORMS)() !== 'daemon')
    throw daemonOnly(operation);
  try {
    return await runAgentHostRead({
      operation,
      daemon: async (attempt) => {
        const client = await daemonSession();
        if (isAllowed && !isAllowed()) throw historyReadFailure();
        attempt.markReached();
        return send(client);
      },
    });
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}

export function historyReadFailure(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.history.readFailed',
    message: 'Archived chat history could not be read.',
    retry: { kind: 'never' },
  });
}

export async function* historyRecords(
  projectId: string | ChatHistoryRecordsParams['scope'],
  view: ChatHistoryRecordsParams['view'],
  chatId?: string,
  isAllowed?: () => boolean,
): AsyncGenerator<ChatHistoryRecord> {
  const scope =
    typeof projectId === 'string' ? historyScope(projectId) : projectId;
  let after: string | undefined;
  do {
    const params = {
      scope,
      view,
      ...(chatId && { chatId }),
      ...(after && { after }),
    };
    const page = await readOnChatDaemon(
      'core.chat.history.records.page',
      (client) => client.query('core.chat.history.records.page', params),
      isAllowed,
    );
    if (
      page.next &&
      (chatId ||
        (after && page.next <= after) ||
        page.next !== page.records[page.records.length - 1]?.chatId)
    )
      throw historyReadFailure();
    yield* page.records;
    after = page.next;
  } while (after);
}

export async function historyMayHoldSharedRun(
  projectId: string,
): Promise<boolean> {
  const scope = historyScope(projectId);
  const result = await readOnChatDaemon(
    'core.chat.history.sharedRun.check',
    (client) => client.query('core.chat.history.sharedRun.check', { scope }),
  );
  return result.mayHoldSharedRun;
}

export async function* chatMessages(
  scope: CanopyQueryParams<'core.chat.transcript.page'>['scope'],
  source: { readonly standaloneHistory?: true } = {},
  isAllowed?: () => boolean,
): AsyncGenerator<PersistedChatMessage> {
  const page = async (
    before?: number,
    transcriptRevision?: number,
  ): Promise<ReturnType<typeof daemonTranscriptPage>> =>
    daemonTranscriptPage(
      await readOnChatDaemon(
        'core.chat.transcript.page',
        (client) =>
          client.query('core.chat.transcript.page', {
            scope,
            ...source,
            before,
            transcriptRevision,
          }),
        isAllowed,
      ),
    );
  const tail = await page();
  const end = tail.before ?? 0;
  let start = 0;
  while (start < end) {
    const before =
      start === 0
        ? end % TRANSCRIPT_PAGE_SIZE || TRANSCRIPT_PAGE_SIZE
        : start + TRANSCRIPT_PAGE_SIZE;
    const window = await page(before, tail.transcriptRevision);
    if (
      (window.before ?? 0) !== start ||
      window.transcriptRevision !== tail.transcriptRevision
    )
      throw historyReadFailure();
    yield* window.messages;
    start = before;
  }
  yield* tail.messages;
}

export const historyMessages = (
  projectId: string,
  chatId: string,
  isAllowed?: () => boolean,
): AsyncGenerator<PersistedChatMessage> =>
  chatMessages(
    { ...historyScope(projectId), chatId },
    { standaloneHistory: true },
    isAllowed,
  );

export function historyZipPage(
  params: ChatHistoryZipParams,
): Promise<ChatHistoryZipResult> {
  return readOnChatDaemon('core.chat.history.zip.page', (client) =>
    client.query('core.chat.history.zip.page', params),
  );
}
