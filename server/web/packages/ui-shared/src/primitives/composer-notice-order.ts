import { warnComposerNoticeOnce } from './composer-notice-dev';

export type ComposerNoticeTier =
  | 'blocking'
  | 'failure'
  | 'turn'
  | 'status'
  | 'suggestion'
  | 'tip';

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

export const COMPOSER_NOTICE_ORDER = [
  blocking('paired-connection'),
  blocking('files-only-computer'),
  blocking('chat-refresh-error'),
  blocking('history-load-error'),
  blocking('returned-message-too-long'),
  blocking('earlier-send-waiting'),
  blocking('cloud-chat-deleted'),
  blocking('worktree-attention'),
  blocking('older-format-chat'),
  blocking('prompting-paused'),
  blocking('billing-setup-gate'),
  blocking('cloud-task-creation'),
  blocking('model-catalog'),
  blocking('model-unavailable'),
  blocking('first-send-failed'),
  blocking('resume-failed'),
  blocking('usage-limit'),
  blocking('no-billing-source'),
  blocking('credit-recovery'),
  blocking('credits-held'),
  blocking('gateway-key'),
  blocking('lifetime-limit'),
  blocking('turn-limit'),
  blocking('gateway-turn-failed'),
  blocking('resource-guard'),
  blocking('project-archive-pending'),
  failure('send-refused'),
  failure('unlock-failed'),
  failure('stop-failed'),
  failure('attachment-problems'),
  failure('draft-restore-failed'),
  failure('prompt-stash-failed'),
  failure('chat-change-failed'),
  failure('action-failed'),
  failure('voice-mode-failed'),
  waits('turn', 'draft-save-failed'),
  waits('turn', 'draft-handoff-waiting'),
  waits('turn', 'empty-completion'),
  waits('turn', 'interrupted-resume'),
  waits('turn', 'stopped-resume'),
  waits('turn', 'catching-up'),
  waits('turn', 'settings-next-turn'),
  waits('turn', 'memory-hold'),
  waits('turn', 'stuck-agent'),
  waits('turn', 'wake-parked'),
  waits('turn', 'transient-retry'),
  waits('turn', 'chat-refreshing'),
  waits('turn', 'transcript-pending'),
  waits('turn', 'files-not-attached'),
  waits('status', 'paired-connection-info'),
  waits('status', 'prompt-stash-saved'),
  waits('status', 'connector-problem'),
  waits('status', 'credits-routing'),
  waits('status', 'model-routing'),
  waits('status', 'model-replaced'),
  waits('status', 'subscription-availability'),
  waits('status', 'unlock-pending'),
  waits('status', 'unlock-confirmed'),
  waits('status', 'secrets-restart'),
  waits('status', 'capabilities-pruned'),
  waits('status', 'live-share-joined'),
  waits('status', 'unranked'),
  waits('suggestion', 'plan-detection'),
  waits('suggestion', 'skill-share'),
  waits('suggestion', 'try-it-sign-in'),
  waits('suggestion', 'skill-suggestion'),
  waits('suggestion', 'scheduled-automations'),
  waits('suggestion', 'organization-items-left-out'),
  waits('suggestion', 'connectors-left-out'),
  waits('suggestion', 'mods-skipped'),
  waits('suggestion', 'recommended-connectors-hint'),
  waits('suggestion', 'chat-shared-context'),
  waits('tip', 'plan-mode-hint'),
  waits('tip', 'github-star'),
  waits('tip', 'onboarding-tip'),
] as const;

export type ComposerNoticeKind = (typeof COMPOSER_NOTICE_ORDER)[number]['kind'];

const RANK_BY_KIND = new Map<string, number>(
  COMPOSER_NOTICE_ORDER.map((entry, index) => [entry.kind, index]),
);

export function composerNoticeRank(kind: ComposerNoticeKind): number {
  return RANK_BY_KIND.get(kind) ?? COMPOSER_NOTICE_ORDER.length;
}

export function composerNoticeOrderEntry(
  kind: ComposerNoticeKind,
): ComposerNoticeOrderEntry<ComposerNoticeKind> | undefined {
  return COMPOSER_NOTICE_ORDER.find((entry) => entry.kind === kind);
}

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

for (const problem of composerNoticeOrderProblems()) {
  warnComposerNoticeOnce(
    `order:${problem}`,
    `COMPOSER_NOTICE_ORDER: ${problem}`,
  );
}
