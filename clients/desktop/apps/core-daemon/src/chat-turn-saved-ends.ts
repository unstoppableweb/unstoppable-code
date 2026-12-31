import {
  withTurnEnd,
  withoutTurnEnd,
  type TurnEnds,
} from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { emptyCompletionTurn } from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import type {
  ChatTurnLaunchAttemptRecord,
  ChatTurnLaunchAttemptsView,
} from './chat-host-ports';
import { turnAutoArchiveMutations } from './chat-turn-auto-archive';

type State = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type Tab = State['tabsFile']['tabs'][number];
type Mutation = Parameters<ChatStateV2Repository['transact']>[1][number];

function savedOutcome(
  current: State,
  record: ChatTurnLaunchAttemptRecord,
): TurnEnds[string]['outcome'] | undefined {
  switch (record.outcome) {
    case 'completed':
      return record.transcriptIncomplete === true ||
        emptyCompletionTurn(current.runtimeByChatId[record.chatId]) ===
          record.messageId
        ? 'failed'
        : 'completed';
    case 'failed':
    case 'cancelled':
      return record.outcome;
    default:
      return undefined;
  }
}

function isEarlierRunsEnd(
  view: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
  saved: TurnEnds[string],
): boolean {
  if (record.acceptedRevision !== undefined || record.wake) return false;
  return view
    .toLedger()
    .records.some(
      (earlier) =>
        earlier.chatId === record.chatId &&
        earlier.messageId === record.messageId &&
        earlier.admissionGeneration < record.admissionGeneration &&
        !earlier.wake &&
        (earlier.state === 'ended'
          ? earlier.outcome === saved.outcome
          : earlier.state === 'rejected' && saved.outcome === 'failed'),
    );
}

export function turnEndsAfter(
  current: State,
  tab: Pick<Tab, 'turnEnds' | 'lastAcceptedUserMessageId'>,
  record: ChatTurnLaunchAttemptRecord,
  endedAt: number,
  view?: ChatTurnLaunchAttemptsView,
): TurnEnds | undefined {
  if (record.state === 'accepted')
    return withoutTurnEnd(tab.turnEnds, record.messageId);
  if (record.state !== 'ended' || record.claim?.host !== undefined)
    return tab.turnEnds;
  const outcome = savedOutcome(current, record);
  if (outcome === undefined) return tab.turnEnds;
  const stored = tab.turnEnds?.[record.messageId];
  const saved =
    stored && view && isEarlierRunsEnd(view, record, stored)
      ? undefined
      : stored;
  if (saved && !(saved.outcome === 'completed' && outcome === 'failed'))
    return tab.turnEnds;
  return withTurnEnd(
    tab.turnEnds,
    record.messageId,
    outcome,
    saved?.endedAt ?? endedAt,
    tab.lastAcceptedUserMessageId,
  );
}

function unacceptedEndsAfter(
  tab: Pick<Tab, 'unacceptedTurnEnds' | 'lastAcceptedUserMessageId'>,
  { state, messageId }: ChatTurnLaunchAttemptRecord,
): Tab['unacceptedTurnEnds'] {
  const ends = tab.unacceptedTurnEnds;
  if (
    state !== 'accepted' ||
    tab.lastAcceptedUserMessageId !== messageId ||
    ends?.[messageId] === undefined
  )
    return ends;
  const { [messageId]: _cleared, ...kept } = ends;
  void _cleared;
  return Object.keys(kept).length > 0 ? kept : undefined;
}

function savedEndMutations(
  current: State,
  view: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
  now: number,
): Mutation[] {
  const tab = current.tabsFile.tabs.find(({ id }) => id === record.chatId);
  if (tab) {
    const turnEnds = turnEndsAfter(current, tab, record, now, view);
    const unacceptedTurnEnds = unacceptedEndsAfter(tab, record);
    const patch = {
      ...(turnEnds !== tab.turnEnds && { turnEnds: turnEnds ?? null }),
      ...(unacceptedTurnEnds !== tab.unacceptedTurnEnds && {
        unacceptedTurnEnds: unacceptedTurnEnds ?? null,
      }),
    };
    return Object.keys(patch).length === 0
      ? []
      : [{ type: 'tab.metadata_patched', tabId: tab.id, patch }];
  }
  const entry = current.archivesFile.archived.find(
    ({ tab: { id } }) => id === record.chatId,
  );
  if (!entry) return [];
  const turnEnds = turnEndsAfter(current, entry.tab, record, now, view);
  const unacceptedTurnEnds = unacceptedEndsAfter(entry.tab, record);
  return turnEnds === entry.tab.turnEnds &&
    unacceptedTurnEnds === entry.tab.unacceptedTurnEnds
    ? []
    : [
        {
          type: 'archive.upserted',
          entry: {
            ...entry,
            tab: { ...entry.tab, turnEnds, unacceptedTurnEnds },
          },
        },
      ];
}

export function withSavedEnd(
  current: State,
  view: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
  now: number,
): State {
  const { tabs } = current.tabsFile;
  if (!tabs.some(({ id }) => id === record.chatId)) return current;
  return {
    ...current,
    tabsFile: {
      ...current.tabsFile,
      tabs: tabs.map((tab) =>
        tab.id === record.chatId
          ? {
              ...tab,
              turnEnds: turnEndsAfter(current, tab, record, now, view),
            }
          : tab,
      ),
    },
  };
}

export function turnRunMutations(
  current: State,
  view: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
  now: number,
): Mutation[] {
  return [
    ...turnAutoArchiveMutations(current, view, record),
    ...savedEndMutations(current, view, record, now),
  ];
}
