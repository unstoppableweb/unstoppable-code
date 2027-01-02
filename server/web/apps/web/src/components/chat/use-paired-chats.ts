import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CORE_QUERY_DEFINITIONS,
  type CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import {
  REMOTE_CORE_DEFAULT_DEADLINE_MS,
  type CoreCallResult,
} from '@canopy/protocol/remote-control';
import { admitsHostId } from '@/lib/canopy-client/host-origin-ids';
import {
  pickChatProviderType,
  type RemoteControlChatSummaryEntity,
} from '@/components/remote-control/remote-control-types';
import type { DirectControlClient } from '@/lib/remote-control-direct/client';

const REREAD_INTERVAL_MS = 5_000;
const LIST_VERSION = 1;
export const LIST_FAILED = "Couldn't load this worktree's chats.";
export const LIST_OUTDATED =
  "Couldn't refresh this worktree's chats. The list may be out of date.";
const NO_CHATS: readonly RemoteControlChatSummaryEntity[] = [];
const RUNNING: ReadonlySet<string> = new Set([
  'queued',
  'running',
  'awaiting_user',
]);
const KEEPS_ROWS: ReadonlySet<string> = new Set([
  'unavailable',
  'deadline_exceeded',
  'conflict',
  'resource_exhausted',
  'cancelled',
  'internal',
]);

export type PairedCore = ReturnType<DirectControlClient['core']>;

export interface PairedChatPlace {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

export interface PairedChats {
  readonly pending: boolean;
  readonly served: boolean | undefined;
  readonly selected: boolean;
  readonly read: boolean;
  readonly failure: string | null;
  readonly summaries: readonly RemoteControlChatSummaryEntity[];
  placeOf(chatId: string): PairedChatPlace | null;
  refresh(): void;
}

interface Offer {
  readonly core: PairedCore;
  readonly serves: boolean | null;
  readonly failure: string | null;
}

interface Listed {
  readonly owner: object;
  readonly read: boolean;
  readonly failure: string | null;
  readonly summaries: readonly RemoteControlChatSummaryEntity[];
}

type Answer =
  | { readonly rows: readonly RemoteControlChatSummaryEntity[] }
  | { readonly failure: string; readonly keepsRows: boolean };

export function usePairedChats({
  core,
  open,
  epoch,
  place,
}: {
  readonly core: PairedCore | null;
  readonly open: boolean;
  readonly epoch: number;
  readonly place: PairedChatPlace | null;
}): PairedChats {
  const workspaceId = place?.workspaceId;
  const worktreeId = place?.worktreeId;
  const target = useMemo(
    () =>
      core === null || workspaceId === undefined || worktreeId === undefined
        ? null
        : { core, place: { workspaceId, worktreeId } },
    [core, workspaceId, worktreeId],
  );
  const [offered, setOffered] = useState<Offer | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [listed, setListed] = useState<Listed | null>(null);
  const read = useRef<() => void>(() => undefined);
  const offer = core !== null && offered?.core === core ? offered : null;
  const serves = offer?.serves === true;
  const unanswered = offer !== null && offer.serves === null;

  useEffect(() => {
    if (core === null || !open) return undefined;
    let cancelled = false;
    const settle = (next: Pick<Offer, 'serves' | 'failure'>): void => {
      if (cancelled) return;
      setOffered((before) => {
        const answered = before?.core === core && before.serves !== null;
        return next.serves === null && answered ? before : { core, ...next };
      });
    };
    void core.lists('core.chat.list', LIST_VERSION).then(
      (answer) => settle({ serves: answer, failure: null }),
      (error: unknown) => settle({ serves: null, failure: reasonOf(error) }),
    );
    return (): void => {
      cancelled = true;
    };
  }, [core, open, epoch, attempt]);

  useEffect(() => {
    if (!open || !unanswered) return undefined;
    return onReturn(() => setAttempt((before) => before + 1));
  }, [open, unanswered]);

  useEffect(() => {
    if (target === null || !open || !serves) return undefined;
    let cancelled = false;
    let running = false;
    let again = false;
    let startedAt = Number.NEGATIVE_INFINITY;
    const settle = (answer: Answer): void => {
      if (cancelled) return;
      setListed((before) =>
        withAnswer(target, before?.owner === target ? before : null, answer),
      );
    };
    const run = async (): Promise<void> =>
      settle(
        toAnswer(
          await target.core.call(
            'core.chat.list',
            LIST_VERSION,
            { scope: target.place },
            { deadlineMs: REMOTE_CORE_DEFAULT_DEADLINE_MS },
          ),
          target.place,
        ),
      );
    const start = (): void => {
      if (cancelled) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
      startedAt = performance.now();
      void run()
        .catch((error: unknown) =>
          settle({ failure: reasonOf(error), keepsRows: true }),
        )
        .finally(() => {
          running = false;
          if (!again) return;
          again = false;
          start();
        });
    };
    read.current = start;
    start();
    const stopListening = onReturn(() => {
      if (performance.now() - startedAt >= REREAD_INTERVAL_MS) start();
    });
    return (): void => {
      cancelled = true;
      read.current = () => undefined;
      stopListening();
    };
  }, [target, open, epoch, serves]);

  const refresh = useCallback((): void => {
    if (unanswered) setAttempt((before) => before + 1);
    else read.current();
  }, [unanswered]);
  const current =
    serves && target !== null && listed?.owner === target ? listed : null;
  const pending = open && core !== null && offer === null;
  const served = offer === null ? undefined : serves || unanswered;
  const failure = offer?.failure ?? current?.failure ?? null;
  return useMemo((): PairedChats => {
    const summaries = current?.summaries ?? NO_CHATS;
    const chatIds = new Set(summaries.map(({ chatId }) => chatId));
    return {
      pending,
      served,
      selected: target !== null,
      read: current?.read === true,
      failure,
      summaries,
      placeOf: (chatId) =>
        target !== null && chatIds.has(chatId) ? target.place : null,
      refresh,
    };
  }, [current, pending, served, failure, target, refresh]);
}

function onReturn(act: () => void): () => void {
  const returned = (): void => {
    if (document.visibilityState === 'visible') act();
  };
  document.addEventListener('visibilitychange', returned);
  window.addEventListener('focus', returned);
  return (): void => {
    document.removeEventListener('visibilitychange', returned);
    window.removeEventListener('focus', returned);
  };
}

const reasonOf = (error: unknown): string =>
  error instanceof Error && error.message.trim() !== ''
    ? error.message
    : LIST_FAILED;

function toAnswer(reply: CoreCallResult, place: PairedChatPlace): Answer {
  if (!reply.ok)
    return {
      failure: reply.error.message.trim() || LIST_FAILED,
      keepsRows: KEEPS_ROWS.has(reply.error.kind),
    };
  const list = CORE_QUERY_DEFINITIONS['core.chat.list'].result.safeParse(
    reply.result,
  );
  return list.success && list.data.nextCursor === null
    ? { rows: toSummaries(list.data, place) }
    : { failure: LIST_FAILED, keepsRows: true };
}

function withAnswer(
  owner: object,
  before: Listed | null,
  answer: Answer,
): Listed {
  const kept = before?.summaries ?? NO_CHATS;
  if ('failure' in answer)
    return {
      owner,
      read: before?.read === true,
      failure: answer.failure,
      summaries: answer.keepsRows ? kept : NO_CHATS,
    };
  return {
    owner,
    read: true,
    failure: null,
    summaries:
      JSON.stringify(kept) === JSON.stringify(answer.rows) ? kept : answer.rows,
  };
}

function toSummaries(
  { items }: CanopyQueryResult<'core.chat.list'>,
  place: PairedChatPlace,
): RemoteControlChatSummaryEntity[] {
  return items.flatMap((item): RemoteControlChatSummaryEntity[] =>
    item.state === 'archived' ||
    item.workspaceId !== place.workspaceId ||
    item.worktreeId !== place.worktreeId ||
    !admitsHostId(item.chatId)
      ? []
      : [
          {
            localId: item.chatId,
            chatId: item.chatId,
            scope: 'worktree',
            workspaceLocalId: place.workspaceId,
            worktreeLocalId: place.worktreeId,
            title: item.title,
            createdAt: item.createdAt,
            ...(item.updatedAt === undefined
              ? {}
              : { lastMessageAt: item.updatedAt }),
            turnActive: RUNNING.has(item.state),
            providerType: pickChatProviderType({
              providerType: item.providerId,
            }),
          },
        ],
  );
}
