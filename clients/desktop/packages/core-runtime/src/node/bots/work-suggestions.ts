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

/*
 * The host's limit on a Bot's unprompted suggestions. In a check-in turn the
 * Bot must claim a suggestion before it offers one; the host grants it only
 * inside the Bot's active hours, once the last one was answered (or is a
 * week old), and under the Bot's rolling 24-hour count.
 */

const HOUR_MS = 60 * 60_000;
/** A granted suggestion counts toward the daily limit for this long. */
export const BOT_SUGGESTION_WINDOW_MS = 24 * HOUR_MS;
/** An unanswered suggestion blocks the next one for this long. */
export const BOT_SUGGESTION_UNANSWERED_HOLD_MS = 7 * 24 * HOUR_MS;

export interface BotSuggestionSettings {
  readonly suggestionsPerDay: BotSuggestionsPerDay;
  readonly activeHours: Readonly<BotActiveHours> | null;
}

export interface BotSuggestionRequest {
  readonly text: string;
  readonly itemId: string | null;
  /**
   * Whether the person sent their own message in the Bot chat after the
   * last granted suggestion; null when the host could not tell, which counts
   * as not answered.
   */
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

/**
 * Decides one claim, checking in order: off, outside active hours, waiting
 * for a reply, daily limit. The first that fails is the refusal. A grant is
 * recorded (newest first, the newest 50 kept) before the Bot replies.
 */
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

/** The time of the Bot's last granted suggestion, or null. */
export function lastBotSuggestionAt(record: BotWorkFile): string | null {
  let latest: string | null = null;
  for (const suggestion of record.suggestions)
    if (latest === null || suggestion.at > latest) latest = suggestion.at;
  return latest;
}
