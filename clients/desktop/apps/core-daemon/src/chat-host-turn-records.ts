import { Buffer } from 'node:buffer';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CORE_CHAT_SCOPE_GRANTS,
  type CoreChatContentReadParams,
  type CoreChatContentReadResult,
  type CoreChatTurnRecordSelector,
} from '@canopy/protocol/canopy-core';

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type TurnDiffs = NonNullable<
  ChatState['tabsFile']['tabs'][number]['turnDiffs']
>;

function selected(
  records: TurnDiffs,
  selector: CoreChatTurnRecordSelector,
): TurnDiffs {
  if ('messageIds' in selector) {
    const wanted = new Set(selector.messageIds);
    return Object.fromEntries(
      Object.entries(records).filter(([id]) => wanted.has(id)),
    );
  }
  return Object.fromEntries(
    Object.entries(records)
      .sort(([, left], [, right]) => right.capturedAt - left.capturedAt)
      .slice(0, selector.newest),
  );
}

const continuesCharacter = (byte: number | undefined): boolean =>
  byte !== undefined && (byte & 0xc0) === 0x80;

function byteRange(
  bytes: Buffer,
  offset: number,
  limit: number,
): CoreChatContentReadResult {
  if (offset > bytes.length || continuesCharacter(bytes[offset]))
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'The offset is not in the turn records.',
      retry: { kind: 'never' },
    });
  let end = Math.min(offset + limit, bytes.length);
  while (end > offset && end < bytes.length && continuesCharacter(bytes[end]))
    end -= 1;
  return {
    text: bytes.subarray(offset, end).toString('utf8'),
    byteLength: bytes.length,
    ...(end < bytes.length ? { nextOffset: end } : {}),
  };
}

const KEPT_TEXTS = 4;
const KEPT_TEXT_MS = 30_000;

export interface ChatTurnRecordTexts {
  take(key: string): Buffer | undefined;
  keep(key: string, bytes: Buffer): void;
  drop(key: string): void;
}

export function createChatTurnRecordTexts(
  now: () => number = Date.now,
): ChatTurnRecordTexts {
  const texts = new Map<
    string,
    { readonly bytes: Buffer; readonly until: number }
  >();
  const sweep = (): void => {
    for (const [key, { until }] of texts) if (until <= now()) texts.delete(key);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sweepLater = (): void => {
    timer ??= setTimeout(() => {
      timer = undefined;
      sweep();
      if (texts.size > 0) sweepLater();
    }, KEPT_TEXT_MS);
    timer.unref();
  };
  return {
    take: (key) => {
      sweep();
      return texts.get(key)?.bytes;
    },
    keep: (key, bytes) => {
      sweep();
      texts.delete(key);
      texts.set(key, { bytes, until: now() + KEPT_TEXT_MS });
      for (const oldest of texts.keys()) {
        if (texts.size <= KEPT_TEXTS) break;
        texts.delete(oldest);
      }
      sweepLater();
    },
    drop: (key) => void texts.delete(key),
  };
}

export async function readChatTurnRecords(
  params: Pick<CoreChatContentReadParams, 'scope' | 'offset' | 'limit'> & {
    readonly target?: CoreChatContentReadParams['target'];
    readonly standaloneHistory?: true;
    readonly turnRecords: CoreChatTurnRecordSelector;
  },
  caller: { readonly grants: readonly string[] },
  open: () => Promise<{
    readonly repository: Pick<ChatStateV2Repository, 'getState'>;
    readonly scope: { readonly projectId: string; readonly worktreeId: string };
  }>,
  texts: ChatTurnRecordTexts,
): Promise<CoreChatContentReadResult> {
  if (!caller.grants.includes(CORE_CHAT_SCOPE_GRANTS.host))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Changed files are read only by the desktop app.',
      retry: { kind: 'never' },
    });
  if (params.target?.kind === 'delegation' || params.standaloneHistory)
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Changed files are read only for a live chat.',
      retry: { kind: 'never' },
    });
  const { chatId } = params.scope;
  const { offset, limit, turnRecords } = params;
  const { repository, scope } = await open();
  const key = JSON.stringify([
    scope.projectId,
    scope.worktreeId,
    chatId,
    turnRecords,
  ]);
  const answer = (bytes: Buffer): CoreChatContentReadResult => {
    const range = byteRange(bytes, offset, limit);
    if (range.nextOffset === undefined) texts.drop(key);
    else texts.keep(key, bytes);
    return range;
  };
  const kept = offset > 0 ? texts.take(key) : undefined;
  if (kept) return answer(kept);
  const state = await repository.getState(
    scope,
    { chatIds: [] },
    { initializeIfMissing: false },
  );
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab || tab.kind === 'file')
    throw new CanopyOperationError({
      kind: 'not_found',
      code: 'core.chat.content.read.notFound',
      message: 'The chat was not found.',
      retry: { kind: 'never' },
    });
  return answer(
    Buffer.from(
      JSON.stringify(selected(tab.turnDiffs ?? {}, turnRecords)),
      'utf8',
    ),
  );
}
