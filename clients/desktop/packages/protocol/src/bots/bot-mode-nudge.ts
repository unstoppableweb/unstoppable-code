/**
 * Bot modes S10 (CAN-10160): the approval-streak nudge, "You approved 5 of 5
 * merges from <Bot> this week. Let it merge on its own?". Pure and
 * browser-safe; no clock is read here.
 *
 * - {@link botApprovalNudgeOutcomes} (main, at list time, with main's clock)
 *   is the one place that decides which of the approvals store's outcomes
 *   count: the Bot's own, in the current context, of an allow-listed class,
 *   in the last 7 days, and none when the store may have dropped one.
 * - {@link botModeNudgeFor} (the window) is the one place that decides the
 *   card: a streak of at least 5 outcomes since the class's Not now mark,
 *   every one an Approve, on a custom Bot whose mode asks for that class and
 *   that may be offered Autopilot here.
 *
 * A heuristic over what the store keeps, not a complete history.
 */
import type { EffectiveBotMode } from './bot-mode';
import { mayOfferAutopilot } from './bot-mode-intro';
import {
  BOT_APPROVAL_LIMITS,
  type BotApprovalRow,
} from '../canopy-core/core/bots/approvals';

/**
 * The classes a streak counts: the ones Asks first and Decides small things
 * ask about and only Autopilot lifts. `shell` is left out on purpose: each
 * command differs, so a run of them is no case for approving everything.
 */
export const BOT_MODE_NUDGE_CLASSES = [
  'merge',
  'send-message',
  'share-settings-delete',
] as const;
export type BotModeNudgeClass = (typeof BOT_MODE_NUDGE_CLASSES)[number];

/** Approvals in a row before the card shows. */
export const BOT_MODE_NUDGE_STREAK = 5;

const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function parseBotModeNudgeClass(
  value: unknown,
): BotModeNudgeClass | undefined {
  return BOT_MODE_NUDGE_CLASSES.find((actionClass) => actionClass === value);
}

/** One answer (or lapse) of a held call, as the window sees it. */
export interface BotModeNudgeOutcome {
  readonly actionClass: BotModeNudgeClass;
  readonly outcome: 'approved' | 'declined' | 'expired';
  /** The store's time of the answer, or of the lapse. */
  readonly at: string;
}

/** The counted outcomes of the chat's acting Bot, oldest first. */
export interface BotModeNudgeOutcomes {
  readonly botId: string;
  readonly outcomes: readonly BotModeNudgeOutcome[];
}

function rowOutcome(
  row: BotApprovalRow,
): Pick<BotModeNudgeOutcome, 'outcome' | 'at'> | null {
  if (row.answer !== null)
    return { outcome: row.answer.decision, at: row.answer.at };
  return row.state === 'expired' && row.closedAt !== null
    ? { outcome: 'expired', at: row.closedAt }
    : null;
}

/**
 * Whether the store may have dropped a closed row of the last 7 days: it
 * keeps at most `closedKept` rows closed more than a day ago (and none past
 * 7 days), so holding that many means older ones of the week may be gone.
 */
function mayHaveDropped(rows: readonly BotApprovalRow[], now: Date): boolean {
  const dayAgo = now.getTime() - BOT_APPROVAL_LIMITS.ttlMs;
  const closedBefore = rows.filter(
    (row) =>
      row.state !== 'pending' &&
      row.state !== 'approved' &&
      Date.parse(row.closedAt ?? row.createdAt) <= dayAgo,
  ).length;
  return closedBefore >= BOT_APPROVAL_LIMITS.closedKept;
}

/**
 * R1–R3: the outcomes a streak may count, from every row the store holds.
 * A row counts when it is `botId`'s, `inContext` (the current context and
 * account) and of an allow-listed class. An answered row counts by its
 * answer, whatever its state now; an unanswered one only once it expired.
 * Only outcomes within 7 days of `now`; none when the store may have
 * dropped a row of those 7 days ({@link mayHaveDropped}).
 */
export function botApprovalNudgeOutcomes(
  rows: readonly BotApprovalRow[],
  botId: string,
  inContext: (row: BotApprovalRow) => boolean,
  now: Date,
): BotModeNudgeOutcomes {
  // Rows of this week may be gone: "N of N this week" can't be known.
  if (mayHaveDropped(rows, now)) return { botId, outcomes: [] };
  const from = now.getTime() - WINDOW_MS;
  const outcomes: BotModeNudgeOutcome[] = [];
  for (const row of rows) {
    if (row.botId !== botId) continue;
    const actionClass = parseBotModeNudgeClass(row.actionClass);
    if (actionClass === undefined) continue;
    const outcome = rowOutcome(row);
    if (outcome === null || !(Date.parse(outcome.at) > from)) continue;
    if (!inContext(row)) continue;
    outcomes.push({ actionClass, ...outcome });
  }
  outcomes.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return { botId, outcomes };
}

/** Not now for one Bot and class: outcomes up to `throughAt` are seen. */
export interface BotModeNudgeMark {
  readonly botId: string;
  readonly actionClass: BotModeNudgeClass;
  readonly throughAt: string;
}

export interface BotModeNudge {
  readonly actionClass: BotModeNudgeClass;
  /** Approvals in the streak; every counted outcome is one. */
  readonly count: number;
  /** What Not now records: every class that qualifies now. */
  readonly notNow: readonly BotModeNudgeMark[];
}

export interface BotModeNudgeInput {
  readonly outcomes: BotModeNudgeOutcomes | null;
  /** The custom Bot the chat's project names; `null` for any other chat. */
  readonly botId: string | null;
  /** The Bot's mode as the chat header shows it; `null` until read. */
  readonly view: {
    readonly effective: EffectiveBotMode;
    readonly overrideSupported: boolean;
    readonly org: { readonly known: boolean } | null;
  } | null;
  readonly marks: readonly BotModeNudgeMark[];
}

/** R4–R6: the card to show, or `null`. */
export function botModeNudgeFor(input: BotModeNudgeInput): BotModeNudge | null {
  const { outcomes, botId, view } = input;
  if (outcomes === null || botId === null || outcomes.botId !== botId)
    return null;
  if (view === null || !view.overrideSupported) return null;
  const mode = view.effective.mode;
  if (mode !== 'asks-first' && mode !== 'decides-small-things') return null;
  if (
    !mayOfferAutopilot(
      view.org === null
        ? null
        : { known: view.org.known, maxMode: view.effective.orgMaxMode },
    )
  )
    return null;
  const qualifying: { mark: BotModeNudgeMark; count: number }[] = [];
  for (const actionClass of BOT_MODE_NUDGE_CLASSES) {
    const mark = input.marks.find(
      (each) => each.botId === botId && each.actionClass === actionClass,
    );
    const seen = mark === undefined ? -Infinity : Date.parse(mark.throughAt);
    const counted = outcomes.outcomes.filter(
      (each) => each.actionClass === actionClass && Date.parse(each.at) > seen,
    );
    if (
      counted.length < BOT_MODE_NUDGE_STREAK ||
      counted.some((each) => each.outcome !== 'approved')
    )
      continue;
    qualifying.push({
      // Outcomes are oldest first: the last is the newest counted.
      mark: { botId, actionClass, throughAt: counted[counted.length - 1].at },
      count: counted.length,
    });
  }
  // The longest streak; a tie keeps the earlier class in the list.
  const shown = qualifying.reduce<(typeof qualifying)[number] | null>(
    (best, each) => (best === null || each.count > best.count ? each : best),
    null,
  );
  return shown === null
    ? null
    : {
        actionClass: shown.mark.actionClass,
        count: shown.count,
        notNow: qualifying.map((each) => each.mark),
      };
}
