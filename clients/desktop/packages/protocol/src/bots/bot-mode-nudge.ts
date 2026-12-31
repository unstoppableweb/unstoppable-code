import type { EffectiveBotMode } from './bot-mode';
import { mayOfferAutopilot } from './bot-mode-intro';
import {
  BOT_APPROVAL_LIMITS,
  type BotApprovalRow,
} from '../canopy-core/core/bots/approvals';

export const BOT_MODE_NUDGE_CLASSES = [
  'merge',
  'send-message',
  'share-settings-delete',
] as const;
export type BotModeNudgeClass = (typeof BOT_MODE_NUDGE_CLASSES)[number];

export const BOT_MODE_NUDGE_STREAK = 5;

const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function parseBotModeNudgeClass(
  value: unknown,
): BotModeNudgeClass | undefined {
  return BOT_MODE_NUDGE_CLASSES.find((actionClass) => actionClass === value);
}

export interface BotModeNudgeOutcome {
  readonly actionClass: BotModeNudgeClass;
  readonly outcome: 'approved' | 'declined' | 'expired';
  readonly at: string;
}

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

export function botApprovalNudgeOutcomes(
  rows: readonly BotApprovalRow[],
  botId: string,
  inContext: (row: BotApprovalRow) => boolean,
  now: Date,
): BotModeNudgeOutcomes {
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

export interface BotModeNudgeMark {
  readonly botId: string;
  readonly actionClass: BotModeNudgeClass;
  readonly throughAt: string;
}

export interface BotModeNudge {
  readonly actionClass: BotModeNudgeClass;
  readonly count: number;
  readonly notNow: readonly BotModeNudgeMark[];
}

export interface BotModeNudgeInput {
  readonly outcomes: BotModeNudgeOutcomes | null;
  readonly botId: string | null;
  readonly view: {
    readonly effective: EffectiveBotMode;
    readonly org: { readonly known: boolean } | null;
  } | null;
  readonly marks: readonly BotModeNudgeMark[];
}

export function botModeNudgeFor(input: BotModeNudgeInput): BotModeNudge | null {
  const { outcomes, botId, view } = input;
  if (outcomes === null || botId === null || outcomes.botId !== botId)
    return null;
  if (view === null) return null;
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
      mark: { botId, actionClass, throughAt: counted[counted.length - 1].at },
      count: counted.length,
    });
  }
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
