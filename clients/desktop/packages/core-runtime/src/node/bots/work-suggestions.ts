import {
  BOT_WORK_LIMITS,
  type BotActiveHours,
  type BotSuggestion,
  type BotSuggestionClaimResult,
  type BotSuggestionsPerDay,
  type BotWorkFile,
} from '@canopy/protocol/canopy-core';
import type { BotWorkIds } from './work';
import { isInsideActiveHours, nextActiveStart } from './work-check-ins';

const HOUR_MS = 60 * 60_000;
export const BOT_SUGGESTION_WINDOW_MS = 24 * HOUR_MS;
export const BOT_SUGGESTION_UNANSWERED_HOLD_MS = 7 * 24 * HOUR_MS;

export interface BotSuggestionSettings {
  readonly suggestionsPerDay: BotSuggestionsPerDay;
  readonly activeHours: Readonly<BotActiveHours> | null;
}

export interface BotSuggestionRequest {
  readonly text: string;
  readonly itemId: string | null;
  readonly personRepliedSince: boolean | null;
}

function refused(
  reason: Extract<BotSuggestionClaimResult, { granted: false }>['reason'],
  retryAfter: Date | null,
): BotSuggestionClaimResult {
  return {
    granted: false,
    reason,
    retryAfter: retryAfter === null ? null : retryAfter.toISOString(),
  };
}

export function claimBotSuggestion(
  record: BotWorkFile,
  request: BotSuggestionRequest,
  settings: BotSuggestionSettings,
  now: Date,
  ids: BotWorkIds,
): { readonly record: BotWorkFile; readonly result: BotSuggestionClaimResult } {
  const unchanged = (
    result: BotSuggestionClaimResult,
  ): { record: BotWorkFile; result: BotSuggestionClaimResult } => ({
    record,
    result,
  });
  if (settings.suggestionsPerDay === 0) return unchanged(refused('off', null));
  if (!isInsideActiveHours(settings.activeHours, now))
    return unchanged(
      refused(
        'outside_active_hours',
        nextActiveStart(settings.activeHours, now),
      ),
    );
  const granted = [...record.suggestions].sort((left, right) =>
    right.at.localeCompare(left.at),
  );
  const last = granted[0];
  if (last !== undefined && request.personRepliedSince !== true) {
    const releasedAt = Date.parse(last.at) + BOT_SUGGESTION_UNANSWERED_HOLD_MS;
    if (releasedAt > now.getTime())
      return unchanged(refused('waiting_for_reply', new Date(releasedAt)));
  }
  const inWindow = granted.filter(
    (suggestion) =>
      Date.parse(suggestion.at) > now.getTime() - BOT_SUGGESTION_WINDOW_MS,
  );
  if (inWindow.length >= settings.suggestionsPerDay) {
    const oldest = inWindow[inWindow.length - 1];
    const freesAt =
      oldest === undefined
        ? now
        : new Date(Date.parse(oldest.at) + BOT_SUGGESTION_WINDOW_MS);
    return unchanged(refused('daily_limit', freesAt));
  }
  const suggestion: BotSuggestion = {
    suggestionId: ids.suggestion(),
    at: now.toISOString(),
    text: request.text,
    itemId: request.itemId,
  };
  return {
    record: {
      ...record,
      suggestions: [suggestion, ...granted].slice(
        0,
        BOT_WORK_LIMITS.suggestions,
      ),
    },
    result: { granted: true, suggestionId: suggestion.suggestionId },
  };
}
