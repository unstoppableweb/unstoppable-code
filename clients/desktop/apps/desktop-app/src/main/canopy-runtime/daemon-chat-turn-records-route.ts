import type {
  CanopyHandlerContext,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { runAgentHostRead } from '@canopy/core-client';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { readTerminalTurnDiffs } from '@canopy/desktop-shared/node/lib/chat-trusted-event-metadata';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';
import type {
  ChatStateChangedEvent,
  ChatTranscriptPageRequest,
  ChatTurnDiffEvent,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  CHAT_TURN_RECORD_MAX_IDS,
  type CoreChatContentReadParams,
  type CoreChatContentReadResult,
  type CoreChatTurnRecordSelector,
} from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import {
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';

type TurnRecords = NonNullable<PersistedChatTab['turnDiffs']>;
interface ChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export const DAEMON_CHAT_TURN_RECORD_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const RANGE_BYTES = 65_536;
const MAX_BYTES = 8 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 5_000;
const LIVE_RECORDS = 4;

export type TurnRecordRangeRead = (
  params: CoreChatContentReadParams,
  signal: AbortSignal,
) => Promise<CoreChatContentReadResult>;

export interface TurnRecordRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly read?: TurnRecordRangeRead;
  readonly warn?: (message: string, error?: unknown) => void;
  readonly timeoutMs?: number;
}

const readOnDaemon: TurnRecordRangeRead = async (params, signal) => {
  try {
    return await runAgentHostRead({
      operation: 'core.chat.content.read',
      daemon: async (attempt) => {
        const client = await openDaemonChatSession(
          'electron-main:chat-turn-records',
          ['core.chat.read'],
        );
        attempt.markReached();
        return client.query('core.chat.content.read', params, { signal });
      },
    });
  } catch (error) {
    throw typedChatDaemonError(error);
  }
};

class TurnRecordsTooLargeError extends Error {}
class TurnRecordsMovedError extends Error {}

async function readText(
  { projectId, worktreeId, chatId }: ChatTarget,
  turnRecords: CoreChatTurnRecordSelector,
  read: TurnRecordRangeRead,
  signal: AbortSignal,
): Promise<string> {
  let text = '';
  let size: number | undefined;
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    signal.throwIfAborted();
    const range: CoreChatContentReadResult = await read(
      {
        scope: { workspaceId: projectId, worktreeId, chatId },
        messageId: 'turn-records',
        blockOrdinal: 0,
        field: 'output',
        offset,
        limit: RANGE_BYTES,
        turnRecords,
      },
      signal,
    );
    if (range.byteLength > MAX_BYTES) throw new TurnRecordsTooLargeError();
    if (
      (size !== undefined && size !== range.byteLength) ||
      (range.nextOffset !== undefined && range.nextOffset <= offset)
    )
      throw new TurnRecordsMovedError();
    size = range.byteLength;
    text += range.text;
    offset = range.nextOffset;
  }
  return text;
}

async function readRecords(
  target: ChatTarget,
  selector: CoreChatTurnRecordSelector,
  read: TurnRecordRangeRead,
  signal: AbortSignal,
  retried = false,
): Promise<TurnRecords> {
  try {
    const stored: unknown = JSON.parse(
      await readText(target, selector, read, signal),
    );
    return readTerminalTurnDiffs(stored) ?? {};
  } catch (error) {
    if (
      error instanceof TurnRecordsTooLargeError &&
      'messageIds' in selector &&
      selector.messageIds.length > 1
    ) {
      const middle = Math.ceil(selector.messageIds.length / 2);
      const halves = [
        selector.messageIds.slice(0, middle),
        selector.messageIds.slice(middle),
      ];
      let records: TurnRecords = {};
      for (const messageIds of halves)
        records = {
          ...records,
          ...(await readRecords(target, { messageIds }, read, signal)),
        };
      return records;
    }
    if (
      !retried &&
      (error instanceof TurnRecordsMovedError || error instanceof SyntaxError)
    )
      return readRecords(target, selector, read, signal, true);
    throw error;
  }
}

const isUnserved = (error: unknown): boolean =>
  error instanceof CanopyOperationError &&
  error.payload.kind === 'invalid_argument';

let unservedLogged = false;

function reportFailure(
  error: unknown,
  warn: NonNullable<TurnRecordRouteOptions['warn']>,
): void {
  if (isUnserved(error)) {
    if (unservedLogged) return;
    unservedLogged = true;
    warn('[chat] The background service does not serve changed files yet.');
    return;
  }
  warn('[chat] The changed files of a chat could not be read.', {
    kind:
      error instanceof CanopyOperationError
        ? error.payload.kind
        : error instanceof Error
          ? error.name
          : typeof error,
  });
}

const hasNoRecords = (projectId: string): boolean =>
  isBotProjectId(projectId) ||
  projectId === PIPELINE_EDITOR_PROJECT_ID ||
  projectId === STANDALONE_CHAT_PROJECT_ID;

const resolveRoute = (
  options: TurnRecordRouteOptions,
): (() => AgentHostRoute) =>
  resolveDaemonChatRoute(DAEMON_CHAT_TURN_RECORD_PLATFORMS, options);

function pageTurnIds(
  page: Pick<TranscriptPage, 'messages' | 'turns'>,
): string[] {
  const ids = new Set<string>();
  for (const message of page.messages)
    if (message.role === 'user') ids.add(message.id);
  for (const turn of page.turns ?? []) {
    ids.add(turn.id);
    for (const id of Object.keys(turn.continuations ?? {})) ids.add(id);
  }
  return [...ids];
}

export async function withPageTurnRecords(
  page: TranscriptPage,
  request: Pick<
    ChatTranscriptPageRequest,
    | 'projectId'
    | 'worktreeId'
    | 'chatId'
    | 'archivedContainerId'
    | 'standaloneHistory'
  >,
  caller: CanopyHandlerContext['caller'],
  options: TurnRecordRouteOptions = {},
): Promise<TranscriptPage> {
  if (
    resolveRoute(options)() !== 'daemon' ||
    !isDaemonRoutableCaller(caller) ||
    request.archivedContainerId !== undefined ||
    request.standaloneHistory === true ||
    hasNoRecords(request.projectId)
  )
    return page;
  const ids = pageTurnIds(page);
  if (ids.length === 0) return page;
  const signal = AbortSignal.timeout(options.timeoutMs ?? PAGE_TIMEOUT_MS);
  try {
    let turnDiffs: TurnRecords = {};
    for (let from = 0; from < ids.length; from += CHAT_TURN_RECORD_MAX_IDS)
      turnDiffs = {
        ...turnDiffs,
        ...(await readRecords(
          request,
          { messageIds: ids.slice(from, from + CHAT_TURN_RECORD_MAX_IDS) },
          options.read ?? readOnDaemon,
          signal,
        )),
      };
    return Object.keys(turnDiffs).length > 0 ? { ...page, turnDiffs } : page;
  } catch (error) {
    reportFailure(error, options.warn ?? logMainProcessWarn);
    return page;
  }
}

export interface TurnRecordEvent extends ChatTarget {
  readonly data: ChatTurnDiffEvent;
}

export function createTurnRecordRelay(
  send: (event: TurnRecordEvent) => void,
  options: TurnRecordRouteOptions & { readonly delayMs?: number } = {},
): (event: ChatStateChangedEvent) => void {
  interface Wanted {
    newest: boolean;
    readonly ids: Set<string>;
  }
  const chats = new Map<string, Wanted>();
  function start(key: string, target: ChatTarget): void {
    setTimeout(() => void run(key, target), options.delayMs ?? 50).unref?.();
  }
  async function run(key: string, target: ChatTarget): Promise<void> {
    const wanted = chats.get(key);
    if (!wanted) return;
    const next: Wanted = { newest: false, ids: new Set() };
    chats.set(key, next);
    const ids = [...wanted.ids].slice(-CHAT_TURN_RECORD_MAX_IDS);
    const selectors: CoreChatTurnRecordSelector[] = [
      ...(ids.length > 0 ? [{ messageIds: ids }] : []),
      ...(wanted.newest ? [{ newest: LIVE_RECORDS }] : []),
    ];
    try {
      const signal = AbortSignal.timeout(options.timeoutMs ?? PAGE_TIMEOUT_MS);
      let records: TurnRecords = {};
      for (const selector of selectors)
        records = {
          ...records,
          ...(await readRecords(
            target,
            selector,
            options.read ?? readOnDaemon,
            signal,
          )),
        };
      for (const [userMessageId, record] of Object.entries(records))
        send({
          ...target,
          data: { type: 'turn_diff', userMessageId, ...record },
        });
    } catch (error) {
      reportFailure(error, options.warn ?? logMainProcessWarn);
    }
    if (next.newest || next.ids.size > 0) start(key, target);
    else chats.delete(key);
  }
  return (event): void => {
    const { projectId, worktreeId } = event;
    if (hasNoRecords(projectId)) return;
    for (const change of event.changes) {
      if (
        (change.type !== 'tab.metadata_patched' &&
          change.type !== 'tab.upserted') ||
        !('turnRecordsChanged' in change) ||
        change.turnRecordsChanged !== true
      )
        continue;
      const chatId =
        change.type === 'tab.upserted' ? change.tab.id : change.tabId;
      const target = { projectId, worktreeId, chatId };
      const key = JSON.stringify([projectId, worktreeId, chatId]);
      const running = chats.get(key);
      const wanted = running ?? { newest: false, ids: new Set<string>() };
      if (change.type === 'tab.upserted')
        for (const id of pageTurnIds({
          messages: change.tab.messages,
          turns: change.tab.transcriptWindow?.turns,
        }))
          wanted.ids.add(id);
      else wanted.newest = true;
      if (running || (!wanted.newest && wanted.ids.size === 0)) continue;
      chats.set(key, wanted);
      start(key, target);
    }
  };
}
