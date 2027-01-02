'use client';

import { SUBAGENT_QUEUE_HELD_BY_STOP_LABEL } from '@canopy/ui-shared';
import { create } from 'zustand';

export type SubagentQueuedDraftState =
  | 'queued'
  | 'sending'
  | 'interrupting'
  | 'awaiting-settle'
  | 'failed';

export interface SubagentQueuedDraft {
  readonly id: string;
  readonly text: string;
  readonly state: SubagentQueuedDraftState;
  readonly error?: string;
  readonly errorDetails?: string;
  readonly retryOnStatusChange?: boolean;
  readonly retryOperation?: 'follow_up' | 'steer' | 'interrupt';
  readonly deliveryOperationId?: string;
  readonly deliveryBaselineOperationId?: string;
  readonly heldByStop?: boolean;
}

export interface SubagentComposerDraftState {
  readonly input: string;
  readonly recipientId: string | null;
  readonly queue: readonly SubagentQueuedDraft[];
  readonly inFlight: boolean;
  readonly error: string | null;
  readonly errorDetails: string | null;
  readonly waitForLiveAfterFollowUp: boolean;
  readonly followUpFromRunGeneration: number | null;
  readonly followUpOperationId: string | null;
  readonly stoppedInFlight: boolean;
}

interface SubagentComposerStoreState {
  readonly drafts: Readonly<Record<string, SubagentComposerDraftState>>;
  ensureDraft: (key: string, recipientId: string) => void;
  setInput: (key: string, input: string) => void;
  setRecipientId: (key: string, recipientId: string) => void;
  enqueueDraft: (
    key: string,
    text: string,
    position?: 'front' | 'back',
  ) => string;
  updateQueuedDraft: (
    key: string,
    id: string,
    update: (draft: SubagentQueuedDraft) => SubagentQueuedDraft,
  ) => void;
  removeQueuedDraft: (key: string, id: string) => void;
  beginOperation: (key: string) => boolean;
  endOperation: (key: string) => void;
  setError: (key: string, error: string | null, details?: string) => void;
  setWaitForLiveAfterFollowUp: (
    key: string,
    wait: boolean,
    fromRunGeneration?: number,
    operationId?: string,
  ) => void;
  holdForStop: (rootChatId: string, subagentIds?: readonly string[]) => void;
  forgetRootChat: (rootChatId: string) => void;
}

const EMPTY_DRAFT: SubagentComposerDraftState = {
  input: '',
  recipientId: null,
  queue: [],
  inFlight: false,
  error: null,
  errorDetails: null,
  waitForLiveAfterFollowUp: false,
  followUpFromRunGeneration: null,
  followUpOperationId: null,
  stoppedInFlight: false,
};

let draftSequence = 0;

export function subagentDraftKey(
  rootChatId: string,
  subagentId: string,
): string {
  return `subagent:${encodeURIComponent(rootChatId)}:${encodeURIComponent(subagentId)}`;
}

export function queuedDraftHeldByStop(
  draft: SubagentQueuedDraft,
): SubagentQueuedDraft {
  return {
    ...draft,
    state: 'failed',
    error: SUBAGENT_QUEUE_HELD_BY_STOP_LABEL,
    errorDetails: undefined,
    retryOnStatusChange: false,
    retryOperation: undefined,
    heldByStop: true,
  };
}

function holdDraft(
  draft: SubagentComposerDraftState,
): SubagentComposerDraftState {
  return {
    ...draft,
    stoppedInFlight: draft.inFlight,
    queue: draft.queue.map((queued) =>
      queued.state === 'queued' || queued.state === 'awaiting-settle'
        ? queuedDraftHeldByStop(queued)
        : { ...queued, heldByStop: true },
    ),
  };
}

function patchDraft(
  state: SubagentComposerStoreState,
  key: string,
  patch: Partial<SubagentComposerDraftState>,
): Readonly<Record<string, SubagentComposerDraftState>> {
  const current = state.drafts[key] ?? EMPTY_DRAFT;
  return { ...state.drafts, [key]: { ...current, ...patch } };
}

export const useSubagentComposerStore = create<SubagentComposerStoreState>()(
  (set) => ({
    drafts: {},
    ensureDraft: (key, recipientId): void => {
      set((state) => {
        if (state.drafts[key]) return state;
        return {
          drafts: { ...state.drafts, [key]: { ...EMPTY_DRAFT, recipientId } },
        };
      });
    },
    setInput: (key, input): void => {
      set((state) => ({
        drafts: patchDraft(state, key, { input, error: null }),
      }));
    },
    setRecipientId: (key, recipientId): void => {
      set((state) => ({ drafts: patchDraft(state, key, { recipientId }) }));
    },
    enqueueDraft: (key, text, position = 'back'): string => {
      const id = `subagent-message-${Date.now()}-${++draftSequence}`;
      set((state) => {
        const current = state.drafts[key] ?? EMPTY_DRAFT;
        const queuedDraft: SubagentQueuedDraft = { id, text, state: 'queued' };
        return {
          drafts: {
            ...state.drafts,
            [key]: {
              ...current,
              queue:
                position === 'front'
                  ? [queuedDraft, ...current.queue]
                  : [...current.queue, queuedDraft],
              error: null,
            },
          },
        };
      });
      return id;
    },
    updateQueuedDraft: (key, id, update): void => {
      set((state) => {
        const current = state.drafts[key] ?? EMPTY_DRAFT;
        const queue = current.queue.map((draft) =>
          draft.id === id ? update(draft) : draft,
        );
        return { drafts: patchDraft(state, key, { queue }) };
      });
    },
    removeQueuedDraft: (key, id): void => {
      set((state) => {
        const current = state.drafts[key] ?? EMPTY_DRAFT;
        return {
          drafts: patchDraft(state, key, {
            queue: current.queue.filter((draft) => draft.id !== id),
          }),
        };
      });
    },
    beginOperation: (key): boolean => {
      let started = false;
      set((state) => {
        const current = state.drafts[key] ?? EMPTY_DRAFT;
        if (current.inFlight) return state;
        started = true;
        return {
          drafts: patchDraft(state, key, {
            inFlight: true,
            stoppedInFlight: false,
            error: null,
          }),
        };
      });
      return started;
    },
    endOperation: (key): void => {
      set((state) => ({ drafts: patchDraft(state, key, { inFlight: false }) }));
    },
    setError: (key, error, details): void => {
      set((state) => ({
        drafts: patchDraft(state, key, {
          error,
          errorDetails: details ?? null,
        }),
      }));
    },
    setWaitForLiveAfterFollowUp: (
      key,
      wait,
      fromRunGeneration,
      operationId,
    ): void => {
      set((state) => ({
        drafts: patchDraft(state, key, {
          waitForLiveAfterFollowUp: wait,
          followUpFromRunGeneration:
            wait && fromRunGeneration !== undefined ? fromRunGeneration : null,
          followUpOperationId: wait ? (operationId ?? null) : null,
        }),
      }));
    },
    holdForStop: (rootChatId, subagentIds): void => {
      const prefix = subagentDraftKey(rootChatId, '');
      const keys =
        subagentIds &&
        new Set(subagentIds.map((id) => subagentDraftKey(rootChatId, id)));
      set((state) => ({
        drafts: Object.fromEntries(
          Object.entries(state.drafts).map(([key, draft]) => [
            key,
            (keys ? keys.has(key) : key.startsWith(prefix))
              ? holdDraft(draft)
              : draft,
          ]),
        ),
      }));
    },
    forgetRootChat: (rootChatId): void => {
      const prefix = `subagent:${encodeURIComponent(rootChatId)}:`;
      set((state) => {
        const drafts = Object.fromEntries(
          Object.entries(state.drafts).filter(
            ([key]) => !key.startsWith(prefix),
          ),
        );
        return { drafts };
      });
    },
  }),
);

export function getSubagentComposerDraft(
  key: string,
): SubagentComposerDraftState {
  return useSubagentComposerStore.getState().drafts[key] ?? EMPTY_DRAFT;
}

export function useSubagentComposerDraft(
  key: string,
): SubagentComposerDraftState {
  return useSubagentComposerStore((state) => state.drafts[key] ?? EMPTY_DRAFT);
}

export function forgetSubagentDrafts(rootChatId: string): void {
  useSubagentComposerStore.getState().forgetRootChat(rootChatId);
}
