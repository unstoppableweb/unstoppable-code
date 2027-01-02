'use client';

import { useSyncExternalStore } from 'react';
import type {
  BotDecisionComment,
  BotDecisionView,
} from '@canopy/protocol/canopy-core';
import {
  changedPicks,
  recommendedPicks,
  type DecisionPicks,
} from './decisions-model';

export interface DecisionDraft {
  readonly picks: DecisionPicks;
  readonly note: string;
  readonly comments: readonly BotDecisionComment[];
  readonly foldedInChat: boolean;
}

export type DecisionDraftMap = ReadonlyMap<string, DecisionDraft>;

export interface DecisionDrafts {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => DecisionDraftMap;
  readonly update: (
    decisionId: string,
    change: (draft: DecisionDraft) => DecisionDraft,
  ) => void;
  readonly clear: (decisionId: string) => void;
}

const EMPTY_DRAFT: DecisionDraft = {
  picks: {},
  note: '',
  comments: [],
  foldedInChat: false,
};

const NO_DRAFTS: DecisionDraftMap = new Map();

export function createDecisionDrafts(): DecisionDrafts {
  const listeners = new Set<() => void>();
  let drafts = NO_DRAFTS;
  const emit = (next: DecisionDraftMap): void => {
    drafts = next;
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => drafts,
    update(decisionId, change) {
      const next = new Map(drafts);
      next.set(decisionId, change(drafts.get(decisionId) ?? EMPTY_DRAFT));
      emit(next);
    },
    clear(decisionId) {
      if (!drafts.has(decisionId)) return;
      const next = new Map(drafts);
      next.delete(decisionId);
      emit(next);
    },
  };
}

const noopSubscribe = (): (() => void) => () => undefined;
const noDrafts = (): DecisionDraftMap => NO_DRAFTS;

export function useDecisionDrafts(
  drafts: DecisionDrafts | undefined,
): DecisionDraftMap {
  return useSyncExternalStore(
    drafts?.subscribe ?? noopSubscribe,
    drafts?.getSnapshot ?? noDrafts,
    noDrafts,
  );
}

function touchedPicks(
  decision: BotDecisionView,
  touched: DecisionPicks,
): DecisionPicks {
  const picks: Record<string, string> = {};
  for (const question of decision.content.questions) {
    const optionId = touched[question.id];
    if (
      optionId !== undefined &&
      question.options.some((option) => option.id === optionId)
    )
      picks[question.id] = optionId;
  }
  return picks;
}

export function draftFor(
  drafts: DecisionDraftMap,
  decision: BotDecisionView,
): DecisionDraft {
  const stored = drafts.get(decision.decisionId) ?? EMPTY_DRAFT;
  return {
    ...stored,
    picks: {
      ...recommendedPicks(decision.content),
      ...touchedPicks(decision, stored.picks),
    },
  };
}

export function hasUnsentAnswer(
  drafts: DecisionDraftMap,
  decision: BotDecisionView,
): boolean {
  const { note, comments, picks } = draftFor(drafts, decision);
  return (
    note.trim() !== '' ||
    comments.length > 0 ||
    changedPicks(decision.content, picks).length > 0
  );
}
