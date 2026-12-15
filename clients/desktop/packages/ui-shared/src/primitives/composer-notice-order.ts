// The one place the order of the notices above a chat's composer lives. A
// composer shows one notice at a time (docs/design/feedback.md, "One composer
// notice at a time"): the entry earliest in this list wins, and the rest wait
// or, for a `failure`, are dropped.

import { warnComposerNoticeOnce } from './composer-notice-dev';

/**
 * Tiers, highest first.
 *
 * - `blocking`: the chat can't proceed, or the notice carries the only way to
 *   recover. Anything here silences every `failure` for as long as it shows,
 *   so it stays strict.
 * - `failure`: news that one action didn't happen, with nothing to do but
 *   close it. Dropped (its `onDismiss` runs) when outranked.
 * - `turn`: state of the running or last turn.
 * - `status`, `suggestion`, `tip`: everything else, in falling importance.
 */
export type ComposerNoticeTier =
  | 'blocking'
  | 'failure'
  | 'turn'
  | 'status'
  | 'suggestion'
  | 'tip';

/**
 * What an outranked notice does. `wait` hides it until it is the highest
 * left; `drop` clears it through its `onDismiss`, so a stale failure never
 * shows late. Only a `failure` drops, and only when its `onDismiss` is a
 * plain clear that loses nothing but the news and re-arms for the next one.
 */
export type ComposerNoticeWhenOutranked = 'wait' | 'drop';

export interface ComposerNoticeOrderEntry<Kind extends string = string> {
  readonly kind: Kind;
  readonly tier: ComposerNoticeTier;
  readonly whenOutranked: ComposerNoticeWhenOutranked;
}

const TIER_ORDER: readonly ComposerNoticeTier[] = [
  'blocking',
  'failure',
  'turn',
  'status',
  'suggestion',
  'tip',
];

function blocking<const Kind extends string>(
  kind: Kind,
): ComposerNoticeOrderEntry<Kind> {
  return { kind, tier: 'blocking', whenOutranked: 'wait' };
}

function failure<const Kind extends string>(
  kind: Kind,
): ComposerNoticeOrderEntry<Kind> {
  return { kind, tier: 'failure', whenOutranked: 'drop' };
}

function waits<const Kind extends string>(
  tier: Exclude<ComposerNoticeTier, 'blocking' | 'failure'>,
  kind: Kind,
): ComposerNoticeOrderEntry<Kind> {
  return { kind, tier, whenOutranked: 'wait' };
}

/**
 * Every composer notice, most important first. A notice's rank is its index.
 * Within a tier the order mirrors the stack's order before the slot existed.
 */
export const COMPOSER_NOTICE_ORDER = [
  // blocking
  blocking('paired-connection'),
  blocking('chat-refresh-error'),
  // Web cloud chat: its history couldn't be read, with Try again.
  blocking('history-load-error'),
  blocking('cloud-chat-deleted'),
  // Web cloud chat: its worktree's archive or recovery, with the choices.
  blocking('worktree-attention'),
  blocking('older-format-chat'),
  blocking('prompting-paused'),
  blocking('billing-setup-gate'),
  blocking('cloud-task-creation'),
  blocking('model-catalog'),
  blocking('model-unavailable'),
  blocking('first-send-failed'),
  blocking('resume-failed'),
  // Above `no-billing-source`: it names the cause, the reset time and both
  // ways forward, where "This chat needs a provider" names only the effect.
  blocking('usage-limit'),
  blocking('no-billing-source'),
  // Web cloud chat: out of credits after a refused send, with the purchase.
  blocking('credit-recovery'),
  blocking('credits-held'),
  blocking('gateway-key'),
  blocking('lifetime-limit'),
  blocking('turn-limit'),
  // A gateway-routed Claude turn failed (CAN-9268). Below the specialized
  // recoveries that own their failures; blocking so a connector notice can't
  // displace the only Try again.
  blocking('gateway-turn-failed'),
  blocking('resource-guard'),
  // Web cloud chat: a refused project archive, holding its Retry.
  blocking('project-archive-pending'),
  // failure
  failure('send-refused'),
  failure('unlock-failed'),
  failure('stop-failed'),
  failure('attachment-problems'),
  failure('draft-restore-failed'),
  failure('chat-change-failed'),
  // Voice mode ended early or couldn't start; dismissing only clears it.
  failure('voice-mode-failed'),
  // turn
  // Waits instead of dropping: a failed draft save is reported once per
  // session, so a drop would hide it until the app restarts.
  waits('turn', 'draft-save-failed'),
  // A Bot's handoff that didn't fit beside the draft (CAN-9556): it stays
  // queued, so it waits rather than drops.
  waits('turn', 'draft-handoff-waiting'),
  waits('turn', 'empty-completion'),
  waits('turn', 'interrupted-resume'),
  waits('turn', 'stopped-resume'),
  waits('turn', 'catching-up'),
  // A send now waits: the running reply keeps its old settings (CAN-7356).
  waits('turn', 'settings-next-turn'),
  waits('turn', 'stuck-agent'),
  // Web cloud chat: the agent stopped replying on its own to background work.
  waits('turn', 'wake-parked'),
  waits('turn', 'transient-retry'),
  waits('turn', 'chat-refreshing'),
  waits('turn', 'transcript-pending'),
  waits('turn', 'files-not-attached'),
  // What the next send does to the running turn (CAN-7355).
  waits('turn', 'steer-by-default'),
  // status
  waits('status', 'paired-connection-info'),
  // A missing connector doesn't stop the chat; in `blocking` it would
  // swallow every failure.
  waits('status', 'connector-problem'),
  waits('status', 'credits-routing'),
  // Web cloud chat: a turn ran on another model than the one picked.
  waits('status', 'model-routing'),
  // A new chat starts on a replacement for the saved model (CAN-8111). It
  // needs nothing done, so it stays out of `blocking`.
  waits('status', 'model-replaced'),
  waits('status', 'subscription-availability'),
  waits('status', 'unlock-pending'),
  waits('status', 'unlock-confirmed'),
  waits('status', 'approvals-upgrade'),
  waits('status', 'secrets-restart'),
  // Web cloud chat: capabilities a save or turn removed for good.
  waits('status', 'capabilities-pruned'),
  // A stack notice that declares no rank.
  waits('status', 'unranked'),
  // suggestion
  waits('suggestion', 'plan-detection'),
  waits('suggestion', 'skill-share'),
  waits('suggestion', 'try-it-sign-in'),
  waits('suggestion', 'skill-suggestion'),
  waits('suggestion', 'scheduled-automations'),
  waits('suggestion', 'organization-items-left-out'),
  waits('suggestion', 'connectors-left-out'),
  waits('suggestion', 'mods-skipped'),
  // An organization recommends tools the member hasn't turned on in this
  // project (CAN-8460). Below the notices about this chat's own state.
  waits('suggestion', 'recommended-connectors-hint'),
  // Web cloud chat: who shared it, or with how many. Standing context with no
  // close, so it ranks lowest and never hides a notice that asks for action.
  waits('suggestion', 'chat-shared-context'),
  // tip
  waits('tip', 'plan-mode-hint'),
  waits('tip', 'github-star'),
  waits('tip', 'onboarding-tip'),
] as const;

/** A composer notice's rank: a kind not in the table doesn't compile. */
export type ComposerNoticeKind = (typeof COMPOSER_NOTICE_ORDER)[number]['kind'];

const RANK_BY_KIND = new Map<string, number>(
  COMPOSER_NOTICE_ORDER.map((entry, index) => [entry.kind, index]),
);

/** The kind's index in `COMPOSER_NOTICE_ORDER`: lower wins. */
export function composerNoticeRank(kind: ComposerNoticeKind): number {
  return RANK_BY_KIND.get(kind) ?? COMPOSER_NOTICE_ORDER.length;
}

/** The order entry for a kind. */
export function composerNoticeOrderEntry(
  kind: ComposerNoticeKind,
): ComposerNoticeOrderEntry<ComposerNoticeKind> | undefined {
  return COMPOSER_NOTICE_ORDER.find((entry) => entry.kind === kind);
}

/**
 * The table's invariants: tiers are contiguous and in tier order, every kind
 * is unique, and every `failure` entry drops while nothing else does.
 * Returns the problems found, none when the table is sound.
 */
export function composerNoticeOrderProblems(
  order: readonly ComposerNoticeOrderEntry[] = COMPOSER_NOTICE_ORDER,
): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  let tierIndex = 0;
  for (const entry of order) {
    if (seen.has(entry.kind)) problems.push(`duplicate kind ${entry.kind}`);
    seen.add(entry.kind);
    const entryTier = TIER_ORDER.indexOf(entry.tier);
    if (entryTier < tierIndex) {
      problems.push(`${entry.kind} is out of tier order`);
    }
    tierIndex = Math.max(tierIndex, entryTier);
    const drops = entry.whenOutranked === 'drop';
    if (drops !== (entry.tier === 'failure')) {
      problems.push(`${entry.kind} must ${drops ? 'wait' : 'drop'}`);
    }
  }
  return problems;
}

// A development build says so at load when the table breaks its invariants.
for (const problem of composerNoticeOrderProblems()) {
  warnComposerNoticeOnce(
    `order:${problem}`,
    `COMPOSER_NOTICE_ORDER: ${problem}`,
  );
}
