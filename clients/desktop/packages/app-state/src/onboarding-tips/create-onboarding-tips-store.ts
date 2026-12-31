import { create } from 'zustand';
import type { CanopyClient } from '@canopy/app-core';
import {
  isOnboardingTipId,
  retainPermanentOnboardingDismissals,
  type OnboardingDismissalId,
  type OnboardingTipDismissals,
  type OnboardingTipId,
  type OnboardingTipsState,
} from '@canopy/protocol/onboarding-tips';
import type { RemoteControlChatSummaryEntity } from '@canopy/protocol/remote-control/shell';
import { createClientStore } from '../create-client-store';
import {
  CLIENT_STORE_DISPOSE,
  type ClientStore,
} from '../client-store-lifecycle';

export type OnboardingTipsStatus = 'idle' | 'loading' | 'ready' | 'unavailable';

export interface CurrentOnboardingTip {
  readonly tipId: OnboardingTipId;
  readonly slot: string;
}

export type OnboardingTipsWorktreeHistory =
  | 'unknown'
  | 'checking'
  | 'fresh'
  | 'used';

export interface OnboardingTipWorktreeChat {
  readonly chatId: string;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly transcript: 'loading' | 'empty' | 'used';
  readonly newlyCreated?: boolean;
}

export function onboardingTipTranscript(
  messages: readonly { readonly role: string }[] | undefined,
  loaded: boolean,
): OnboardingTipWorktreeChat['transcript'] {
  if (
    messages?.some(
      (message) => message.role === 'user' || message.role === 'assistant',
    )
  )
    return 'used';
  return messages !== undefined && loaded ? 'empty' : 'loading';
}

type WorktreeChatTarget = Pick<
  OnboardingTipWorktreeChat,
  'workspaceLocalId' | 'worktreeLocalId' | 'chatId'
>;

function chatKey(chat: {
  readonly workspaceLocalId?: string;
  readonly worktreeLocalId?: string;
  readonly chatId: string;
}): string {
  return JSON.stringify([
    chat.workspaceLocalId,
    chat.worktreeLocalId,
    chat.chatId,
  ]);
}

export interface OnboardingTipArrival {
  readonly key?: string;
  readonly worktreeChat?: OnboardingTipWorktreeChat;
}

export interface OnboardingTipsStoreState {
  readonly status: OnboardingTipsStatus;
  readonly dismissed: OnboardingTipDismissals;
  readonly current: CurrentOnboardingTip | null;
  readonly held: boolean;
  readonly worktreeHistory: OnboardingTipsWorktreeHistory;
  readonly load: () => void;
  readonly sync: (dismissed: OnboardingTipDismissals) => void;
  readonly arrive: (
    slot: string,
    eligible: readonly OnboardingTipId[],
    arrival?: OnboardingTipArrival,
  ) => void;
  readonly leave: (slot: string) => void;
  readonly dismiss: (tipId: OnboardingDismissalId) => void;
  readonly reset: () => Promise<void>;
  readonly holdForNotice: (noticeKey?: string) => void;
  readonly noteTurnSent: (turn: { readonly worktreeChat: boolean }) => void;
  readonly noteWorktreeChatCreated: (
    chat: WorktreeChatTarget,
    confirmation?: Promise<boolean>,
  ) => void;
}

interface SlotArrival {
  readonly key: string | undefined;
  ready: boolean;
  blocked: boolean;
  eligible: readonly OnboardingTipId[];
  worktreeChat: OnboardingTipWorktreeChat | undefined;
  worktree: { pending: number } | { fresh: boolean } | null;
  retryWhenSettled: boolean;
}

function summaryHistory(
  summary: RemoteControlChatSummaryEntity,
): 'used' | 'empty' | 'unknown' {
  if (typeof summary.messageCount === 'number') {
    return summary.messageCount > 0
      ? 'used'
      : summary.messageCount === 0
        ? 'empty'
        : 'unknown';
  }
  if (summary.lastMessageRole != null || summary.lastMessageAt != null) {
    return 'used';
  }
  return 'unknown';
}

export function createOnboardingTipsStore(
  client: CanopyClient,
): ClientStore<OnboardingTipsStoreState> {
  let generation = 0;
  let disposed = false;
  let sessionDismissed: OnboardingTipDismissals = {};
  let stopWatchingFocus: (() => void) | null = null;
  let stopWatchingSource: (() => void) | null = null;
  let stopWatchingChanges: (() => void) | null = null;
  let stopWatchingConnection: (() => void) | null = null;
  let sourceGeneration = 0;
  const waiting = new Map<string, readonly OnboardingTipId[]>();
  let resets = 0;
  const arrivals = new Map<string, SlotArrival>();
  const heldNotices = new Set<string>();
  let historyQuery: number | null = null;
  let historyQueries = 0;
  let worktreeChats = new Map<string, 'used' | 'empty' | 'unknown'>();
  const newlyCreatedChats = new Set<string>();
  const confirmedCreatedChats = new Set<string>();

  const store: ClientStore<OnboardingTipsStoreState> =
    create<OnboardingTipsStoreState>()((set, get) => {
      const read = (): void => {
        if (client.capabilities.onboardingTips !== true) {
          set({ status: 'unavailable', current: null });
          return;
        }
        generation += 1;
        const request = generation;
        if (get().status === 'idle') set({ status: 'loading' });
        client
          .query('onboardingTips.get', {})
          .then((state) => {
            if (disposed || request !== generation) return;
            accept(state.dismissed);
          })
          .catch(() => {
            if (disposed || request !== generation) return;
            if (get().status !== 'ready') {
              set({ status: 'unavailable', current: null });
            }
          });
      };

      const accept = (stored: OnboardingTipDismissals): void => {
        const current = get().current;
        const dismissed = {
          ...retainPermanentOnboardingDismissals(get().dismissed),
          ...stored,
          ...sessionDismissed,
        };
        for (const arrival of Array.from(arrivals.values())) {
          if (
            arrival.ready &&
            arrival.eligible.some(
              (id) =>
                dismissed[id] !== undefined &&
                get().dismissed[id] === undefined,
            )
          ) {
            arrival.blocked = true;
            arrival.worktree = null;
          }
        }
        set({
          status: 'ready',
          dismissed,
          current:
            current !== null && dismissed[current.tipId] !== undefined
              ? null
              : current,
        });
      };

      const markWorktreeUsed = (): void => {
        for (const arrival of Array.from(arrivals.values())) {
          if (arrival.worktree !== null) arrival.worktree = { fresh: false };
        }
        for (const [slot, eligible] of Array.from(waiting.entries())) {
          const rest = eligible.filter((id) => id !== 'worktree-chat');
          if (rest.length > 0) waiting.set(slot, rest);
          else waiting.delete(slot);
        }
        const current = get().current;
        set({
          worktreeHistory: 'used',
          current: current?.tipId === 'worktree-chat' ? null : current,
        });
      };

      const rememberCreated = (chat: WorktreeChatTarget): void => {
        const key = chatKey(chat);
        if (!confirmedCreatedChats.has(key) && confirmedCreatedChats.size > 0)
          markWorktreeUsed();
        confirmedCreatedChats.add(key);
        newlyCreatedChats.add(key);
      };

      const freshFor = (chatId: string): boolean =>
        get().worktreeHistory !== 'used' &&
        newlyCreatedChats.has(chatId) &&
        worktreeChats.size === 1 &&
        worktreeChats.get(chatId) === 'empty';

      const recordHistory = (chats: typeof worktreeChats | null): void => {
        const history = get().worktreeHistory;
        if (chats === null) {
          if (history === 'checking') set({ worktreeHistory: 'unknown' });
          return;
        }
        worktreeChats = chats;
        if (history === 'used') return;
        if (
          Array.from(chats.values()).includes('used') ||
          chats.size > 1 ||
          Array.from(chats.keys()).some((id) => !newlyCreatedChats.has(id))
        )
          markWorktreeUsed();
        else
          set({
            worktreeHistory:
              chats.size === 1 &&
              !Array.from(chats.values()).includes('unknown')
                ? 'fresh'
                : 'unknown',
          });
      };

      const finishVisits = (request: number, succeeded: boolean): void => {
        const retries: SlotArrival[] = [];
        for (const [slot, arrival] of Array.from(arrivals.entries())) {
          const worktree = arrival.worktree;
          if (worktree === null || !('pending' in worktree)) continue;
          if (worktree.pending !== request) continue;
          const chatId = arrival.worktreeChat
            ? chatKey(arrival.worktreeChat)
            : undefined;
          const fresh = succeeded && chatId !== undefined && freshFor(chatId);
          const retry = arrival.retryWhenSettled;
          arrival.retryWhenSettled = false;
          arrival.worktree = { fresh };
          if (fresh) show(slot, arrival);
          else if (
            retry &&
            !arrival.blocked &&
            arrival.eligible.includes('worktree-chat') &&
            arrival.worktreeChat?.transcript === 'empty' &&
            get().dismissed['worktree-chat'] === undefined &&
            get().worktreeHistory !== 'used'
          )
            retries.push(arrival);
        }
        for (const arrival of retries) {
          arrival.worktree = { pending: checkHistory() };
        }
      };

      const checkHistory = (): number => {
        if (historyQuery !== null) return historyQuery;
        historyQueries += 1;
        const request = historyQueries;
        const source = sourceGeneration;
        historyQuery = request;
        if (get().worktreeHistory !== 'used') {
          set({ worktreeHistory: 'checking' });
        }
        const settle = (chats: typeof worktreeChats | null): void => {
          if (
            disposed ||
            source !== sourceGeneration ||
            historyQuery !== request
          )
            return;
          historyQuery = null;
          recordHistory(chats);
          finishVisits(request, chats !== null);
        };
        client
          .query('session.snapshot', {
            includeChatSummaries: true,
            compactChats: true,
          })
          .then((snapshot) => {
            const chats = new Map<string, 'used' | 'empty' | 'unknown'>();
            let complete = true;
            let used = false;
            for (const summary of snapshot.chatSummaries) {
              if (summary.scope !== 'worktree') continue;
              const evidence = summaryHistory(summary);
              if (!summary.workspaceLocalId || !summary.worktreeLocalId)
                complete = false;
              if (evidence === 'used') used = true;
              chats.set(chatKey(summary), evidence);
            }
            settle(complete || used ? chats : null);
          })
          .catch(() => settle(null));
        return request;
      };

      const allowed = (arrival: SlotArrival): readonly OnboardingTipId[] =>
        arrival.eligible.filter((id) => {
          if (id !== 'worktree-chat') return true;
          const worktree = arrival.worktree;
          return (
            get().worktreeHistory !== 'used' &&
            arrival.worktreeChat?.transcript === 'empty' &&
            worktree !== null &&
            'fresh' in worktree &&
            worktree.fresh
          );
        });

      const show = (slot: string, arrival: SlotArrival): void => {
        const { status, current, dismissed, held } = get();
        if (status !== 'ready') return;
        const eligible =
          held || arrival.blocked
            ? []
            : allowed(arrival).filter((id) => dismissed[id] === undefined);
        if (current !== null && current.slot !== slot) {
          if (eligible.length > 0) waiting.set(slot, eligible);
          else waiting.delete(slot);
          return;
        }
        waiting.delete(slot);
        if (current !== null && eligible.includes(current.tipId)) return;
        const tipId = eligible[0];
        set({ current: tipId === undefined ? null : { tipId, slot } });
      };

      const refreshPermanentDismissals = (): void => {
        if (disposed || client.capabilities.onboardingTips !== true) return;
        if (get().status !== 'ready') {
          read();
          return;
        }
        const sourceAtStart = sourceGeneration;
        void client
          .query('onboardingTips.get', {})
          .then(({ dismissed }) => {
            if (disposed || sourceAtStart !== sourceGeneration) return;
            const permanent = retainPermanentOnboardingDismissals(dismissed);
            set({ dismissed: { ...get().dismissed, ...permanent } });
          })
          .catch(() => undefined);
      };

      return {
        status: 'idle',
        dismissed: {},
        current: null,
        held: false,
        worktreeHistory: 'unknown',
        load: (): void => {
          if (disposed) return;
          stopWatchingChanges ??= client.subscribe(
            'onboardingTips.changed',
            refreshPermanentDismissals,
          );
          stopWatchingConnection ??= client.subscribe(
            'connection.status',
            ({ status }) => {
              if (disposed || status !== 'active') return;
              if (get().status === 'ready') refreshPermanentDismissals();
              else if (get().status === 'unavailable') read();
            },
          );
          if (stopWatchingSource === null) {
            stopWatchingSource =
              client.subscribeOnboardingTipsSourceChange?.(() => {
                sourceGeneration += 1;
                generation += 1;
                resets += 1;
                sessionDismissed = {};
                waiting.clear();
                historyQuery = null;
                worktreeChats = new Map();
                newlyCreatedChats.clear();
                confirmedCreatedChats.clear();
                for (const [slot, arrival] of Array.from(arrivals.entries())) {
                  if (arrival.blocked) arrival.worktree = null;
                  else arrivals.delete(slot);
                }
                set({
                  status: 'idle',
                  dismissed: {},
                  current: null,
                  worktreeHistory: 'unknown',
                });
                read();
              }) ?? null;
          }
          const { status } = get();
          if (status !== 'idle' && status !== 'unavailable') return;
          read();
          if (stopWatchingFocus !== null || typeof window === 'undefined') {
            return;
          }
          const onFocus = (): void => {
            const { status } = get();
            if (status === 'ready' || status === 'unavailable') read();
          };
          const onVisibility = (): void => {
            if (document.visibilityState === 'visible') onFocus();
          };
          window.addEventListener('focus', onFocus);
          document.addEventListener('visibilitychange', onVisibility);
          stopWatchingFocus = (): void => {
            window.removeEventListener('focus', onFocus);
            document.removeEventListener('visibilitychange', onVisibility);
          };
        },
        sync: (dismissed): void => {
          if (get().status !== 'ready') return;
          generation += 1;
          accept(dismissed);
        },
        arrive: (slot, eligible, visit = {}): void => {
          if (disposed) return;
          const previous = arrivals.get(slot);
          const isNewVisit =
            previous === undefined ||
            visit.key === undefined ||
            previous.key !== visit.key ||
            (previous.worktreeChat &&
              visit.worktreeChat &&
              chatKey(previous.worktreeChat) !== chatKey(visit.worktreeChat));
          const arrival: SlotArrival = isNewVisit
            ? {
                key: visit.key,
                ready: false,
                blocked: get().held,
                eligible,
                worktreeChat: visit.worktreeChat,
                worktree: null,
                retryWhenSettled: false,
              }
            : previous;
          const transcriptBecameEmpty =
            arrival.worktreeChat?.transcript === 'loading' &&
            visit.worktreeChat?.transcript === 'empty';
          if (
            transcriptBecameEmpty &&
            arrival.worktree !== null &&
            'pending' in arrival.worktree
          )
            arrival.retryWhenSettled = true;
          const retryHistory =
            transcriptBecameEmpty &&
            arrival.worktree !== null &&
            'fresh' in arrival.worktree &&
            !arrival.worktree.fresh;
          if (
            !isNewVisit &&
            arrival.eligible.some((id) => !eligible.includes(id))
          ) {
            arrival.blocked = true;
            arrival.worktree = null;
          }
          arrival.eligible = eligible;
          arrival.worktreeChat = visit.worktreeChat;
          if (
            eligible.includes('worktree-chat') &&
            visit.worktreeChat?.newlyCreated === true
          ) {
            rememberCreated(visit.worktreeChat);
          }
          arrivals.set(slot, arrival);
          if (get().status !== 'ready') return;
          const firstReady = !arrival.ready;
          arrival.ready = true;
          if (
            eligible.includes('worktree-chat') &&
            visit.worktreeChat?.transcript === 'used'
          ) {
            if (get().worktreeHistory !== 'used') markWorktreeUsed();
          } else if (
            (isNewVisit || firstReady || retryHistory) &&
            !arrival.blocked &&
            eligible.includes('worktree-chat') &&
            visit.worktreeChat !== undefined &&
            get().dismissed['worktree-chat'] === undefined &&
            get().worktreeHistory !== 'used'
          ) {
            arrival.worktree = { pending: checkHistory() };
          }
          show(slot, arrival);
        },
        leave: (slot): void => {
          waiting.delete(slot);
          arrivals.delete(slot);
          if (get().current?.slot !== slot) return;
          const { dismissed } = get();
          for (const [next] of Array.from(waiting.entries())) {
            const arrival = arrivals.get(next);
            const tipId =
              !get().held && arrival && !arrival.blocked
                ? allowed(arrival).find((id) => dismissed[id] === undefined)
                : undefined;
            waiting.delete(next);
            if (tipId !== undefined) {
              set({ current: { tipId, slot: next } });
              return;
            }
          }
          set({ current: null });
        },
        dismiss: (tipId): void => {
          const { dismissed, current } = get();
          const isTip = isOnboardingTipId(tipId);
          if (!isTip && dismissed[tipId] !== undefined) return;
          const sourceAtStart = sourceGeneration;
          const resetsAtStart = resets;
          const dismissedAt = dismissed[tipId] ?? new Date().toISOString();
          if (isTip) {
            sessionDismissed = {
              [tipId]: dismissedAt,
              ...sessionDismissed,
            };
            waiting.clear();
            for (const arrival of Array.from(arrivals.values())) {
              arrival.blocked = true;
              arrival.worktree = null;
            }
            set({
              dismissed:
                dismissed[tipId] === undefined
                  ? { ...dismissed, [tipId]: dismissedAt }
                  : dismissed,
              current: current?.tipId === tipId ? null : current,
            });
          }
          client
            .command('onboardingTips.update', { action: 'dismiss', tipId })
            .then((state) => {
              if (
                disposed ||
                sourceGeneration !== sourceAtStart ||
                (isTip && resets !== resetsAtStart)
              )
                return;
              if (!isTip) {
                set({
                  dismissed: {
                    ...get().dismissed,
                    ...retainPermanentOnboardingDismissals(state.dismissed),
                  },
                });
                return;
              }
              if (state.dismissed[tipId] !== undefined) {
                const unconfirmed = { ...sessionDismissed };
                delete unconfirmed[tipId];
                sessionDismissed = unconfirmed;
              }
              if (resets !== resetsAtStart) return;
              generation += 1;
              accept(state.dismissed);
            })
            .catch(() => {});
        },
        reset: async (): Promise<void> => {
          const unconfirmed = sessionDismissed;
          const sourceAtStart = sourceGeneration;
          sessionDismissed = retainPermanentOnboardingDismissals(unconfirmed);
          waiting.clear();
          for (const arrival of Array.from(arrivals.values())) {
            arrival.blocked = true;
            arrival.worktree = null;
          }
          resets += 1;
          generation += 1;
          const request = generation;
          let state: OnboardingTipsState;
          try {
            state = await client.command('onboardingTips.update', {
              action: 'reset',
            });
          } catch (error) {
            if (!disposed && sourceAtStart === sourceGeneration) {
              sessionDismissed = { ...unconfirmed, ...sessionDismissed };
            }
            throw error;
          }
          if (disposed || request !== generation) return;
          accept(state.dismissed);
        },
        holdForNotice: (noticeKey): void => {
          if (noticeKey !== undefined) {
            if (heldNotices.has(noticeKey)) return;
            heldNotices.add(noticeKey);
          } else if (get().held) {
            return;
          }
          for (const arrival of Array.from(arrivals.values())) {
            arrival.blocked = true;
            arrival.worktree = null;
          }
          waiting.clear();
          set({ held: true, current: null });
        },
        noteTurnSent: ({ worktreeChat }): void => {
          if (get().held) set({ held: false });
          if (worktreeChat && get().worktreeHistory !== 'used') {
            markWorktreeUsed();
          }
        },
        noteWorktreeChatCreated: (chat, confirmation): void => {
          if (disposed) return;
          if (confirmation === undefined) {
            rememberCreated(chat);
            return;
          }
          const source = sourceGeneration;
          const key = chatKey(chat);
          newlyCreatedChats.add(key);
          const settle = (created: boolean): void => {
            if (disposed || source !== sourceGeneration) return;
            if (created) rememberCreated(chat);
            else if (!confirmedCreatedChats.has(key))
              newlyCreatedChats.delete(key);
          };
          void confirmation.then(settle, () => settle(false));
        },
      };
    });

  store[CLIENT_STORE_DISPOSE] = (): void => {
    disposed = true;
    stopWatchingFocus?.();
    stopWatchingFocus = null;
    stopWatchingSource?.();
    stopWatchingSource = null;
    stopWatchingChanges?.();
    stopWatchingChanges = null;
    stopWatchingConnection?.();
    stopWatchingConnection = null;
  };
  return store;
}

export const useOnboardingTipsStore = createClientStore(
  createOnboardingTipsStore,
);
