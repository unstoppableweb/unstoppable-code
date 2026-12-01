// ---------------------------------------------------------------------------
// People-leaderboard Impact Score (pure, fully unit-testable).
//
// Models the `/eng-dashboard` Impact metric on the subset of signals Canopy
// can honestly derive: PR substance (conventional-commit type + soft-capped
// diff size) parsed from the plaintext PR `title`, Linear-ticket linkage and
// cross-repo coordination from `title` + `repoId`, then augmented with a
// Canopy-native signal eng-dashboard lacks — plan->ship execution (a capped
// execution bonus).
//
// A fourth term covers non-code delivery: Cowork Work Entries, the non-code
// analogue of a merged PR (a container of finished work with a size and a
// beneficiary). Primary agent work is scored, but raw volume alone cannot
// carry the score: tool calls only modulate turns, read actions weigh far less
// than mutations, and the term is soft-capped. Tokens and cost remain
// display-only.
//
// Scoring is deliberately positive-only: review approval and merge conflicts
// are intentionally NOT scored (review approval overlaps with merge rate and a
// fixed-then-approved PR reads as a clean approval; conflicts are a normal
// parallel-work artifact). Those remain available as display-only columns.
//
// Honesty constraints:
//   - No reviewer identity / review rounds / commit frequency / branch
//     staleness => eng-dashboard's Collaboration category is out of scope.
//   - No file paths stored => the eng-dashboard file-path complexity
//     multiplier is omitted.
//   - Cross-author revert penalties are not derivable => omitted.
//
// Every weight lives in `IMPACT_WEIGHTS` so the formula is reviewable/tunable.
// This module is dependency-free apart from protocol types (which are
// themselves dependency-free) and must never read encrypted bodies/summaries.
// ---------------------------------------------------------------------------

import type {
  PrCheckStatusValue,
  PrReviewStatusValue,
  PrStateValue,
  TelemetryImpactBucket,
  TelemetryTimeGranularity,
  TelemetryUserLeaderboardRow,
} from '@canopy/protocol/telemetry';
import {
  UNKNOWN_USER_KEY,
  UNKNOWN_USER_LABEL,
} from '@canopy/protocol/settings/digest-report';

/** Recognized conventional-commit types we score (plus `none` fallback). */
export type PrImpactType =
  | 'feat'
  | 'fix'
  | 'refactor'
  | 'perf'
  | 'infra'
  | 'ci'
  | 'build'
  | 'chore'
  | 'test'
  | 'docs'
  | 'style'
  | 'revert'
  | 'none';

/**
 * All tunable Impact weights in one block. Base-point rules mirror the plan's
 * table; the soft cap + bonus/multiplier constants are copied from
 * eng-dashboard so a single huge PR cannot dominate.
 */
export const IMPACT_WEIGHTS = {
  /** Soft cap on (additions + deletions); overflow counts at `effOverflowRate`. */
  effSoftCap: 1000,
  effOverflowRate: 0.25,

  feat: { highEff: 500, high: 6, midEff: 150, mid: 3, base: 2 },
  fix: { critical: 4, largeEff: 200, large: 3, base: 2 },
  refactor: { heavyDeleteThreshold: 200, heavyDelete: 5, base: 2 },
  perf: 3,
  /** infra / ci / build / chore(deps). */
  infra: 2,
  test: { largeEff: 150, large: 2, base: 1 },
  /** docs / style / plain chore. */
  docsStyleChore: 0.5,
  /** Unrecognized type. */
  none: 1,

  /** + per merged PR whose title carries a Linear-style ticket id. */
  linkageBonus: 0.5,
  /**
   * + per merged PR participating in a ticket that spans >= 2 distinct repos
   * within the same user's merged PRs in range.
   */
  crossRepoBonus: 1.0,

  /** + per implemented plan in range (capped at the user's prsMerged). */
  executionBonusPerPlan: 1.0,

  /**
   * Non-code delivery track (Cowork Work Entries). A Work Entry is the non-code
   * analogue of a merged PR: a finished unit of work with a size and a
   * beneficiary. Raw chat volume is deliberately NOT scored: an entry earns the
   * flat `engaged` rate only after a real multi-turn conversation, and earns
   * size points only from artifact/external substance. The per-entry ceiling
   * (3.0) sits well below a large feat (6) so a chat container can never
   * outscore a shipped feature.
   *
   * `linkageBonus` and `doneBonus` are self-attested (unlike a merged PR, which
   * needs someone else's review and merge), so `rawDeliveryPointsForEntry` caps
   * their combined value at the entry's own substance — they can at most double
   * a real entry, never carry a thin one.
   */
  delivery: {
    minSuccessTurns: 3,
    minArtifactActions: 3,
    minExternalActions: 3,
    engaged: 0.1,
    base: 0.25,
    artifactSoftCap: 60,
    artifactOverflowRate: 0.25,
    highArtifacts: 40,
    high: 1.5,
    midArtifacts: 10,
    mid: 0.5,
    externalActionThreshold: 5,
    externalActionBonus: 0.25,
    linkageBonus: 0.5,
    doneBonus: 0.5,
    entrySoftCap: 25,
    entryOverflowRate: 0.25,
    sharedRunBonus: 1.0,
  },

  agentWork: {
    mutatingWeight: 1,
    orchestrationWeight: 0.5,
    readWeight: 0.15,
    toolUnitRate: 0.1,
    pointsPerUnit: 0.01,
    unitSoftCap: 1500,
    overflowRate: 0.25,
  },
} as const;

/** Critical/hotfix keywords that upgrade a `fix` to the higher base. */
const CRITICAL_FIX_PATTERN = /critical|hotfix|incident|urgent|production/i;

/** Ticket-id pattern (`ABC-123`); case-insensitive for linkage detection. */
const TICKET_ID_PATTERN = /[A-Z]+-\d+/gi;

/** Conventional-commit prefix: `type(scope)!: ...`. */
const CONVENTIONAL_PREFIX = /^([a-z]+)(?:\(([^)]*)\))?!?:/;

/**
 * Leading ticket-style prefix on a PR title: at most one bracketed tag
 * (`[CAN-123]`, `[no-ticket]`, `[WIP]`) followed by at most one bare ticket id
 * (`CAN-123`), each optionally followed by a `:` or `-` separator and
 * whitespace. Anchored, non-repeating (so `[CAN-1] [WIP] feat:` is left
 * alone), and case-insensitive so `[can-1] FEAT:` is handled like
 * `[CAN-1] feat:`. Only used to locate the conventional-commit type; ticket
 * ids are still extracted from the full original title.
 */
const TICKET_TITLE_PREFIX =
  /^\s*(?:\[[^\]]*\]\s*(?:[:-]\s*)?)?(?:[a-z]+-\d+(?=[\s:-]|$)\s*(?:[:-]\s*)?)?/i;

const RECOGNIZED_TYPES: ReadonlySet<string> = new Set([
  'feat',
  'fix',
  'refactor',
  'perf',
  'infra',
  'ci',
  'build',
  'chore',
  'test',
  'docs',
  'style',
]);

interface ConventionalParts {
  type: PrImpactType;
  scope: string | null;
}

/** Drop a leading ticket-style prefix so the type that follows can be parsed. */
function stripTicketPrefix(title: string): string {
  return title.replace(TICKET_TITLE_PREFIX, '');
}

function parseConventional(title: string): ConventionalParts {
  const trimmed = stripTicketPrefix(title).trim().toLowerCase();
  // Word-boundary match only: "revert: x" / "revert foo" are reverts, but
  // "reverting to a cleaner approach" is a normal PR and must not score 0.
  if (/^revert\b/.test(trimmed)) {
    return { type: 'revert', scope: null };
  }
  const match = CONVENTIONAL_PREFIX.exec(trimmed);
  if (!match) {
    return { type: 'none', scope: null };
  }
  const rawType = match[1];
  const scope = match[2] ? match[2].trim() : null;
  if (!RECOGNIZED_TYPES.has(rawType)) {
    return { type: 'none', scope };
  }
  // `rawType` is a recognized conventional-commit token; narrow it.
  const type: PrImpactType =
    rawType === 'feat'
      ? 'feat'
      : rawType === 'fix'
        ? 'fix'
        : rawType === 'refactor'
          ? 'refactor'
          : rawType === 'perf'
            ? 'perf'
            : rawType === 'infra'
              ? 'infra'
              : rawType === 'ci'
                ? 'ci'
                : rawType === 'build'
                  ? 'build'
                  : rawType === 'chore'
                    ? 'chore'
                    : rawType === 'test'
                      ? 'test'
                      : rawType === 'docs'
                        ? 'docs'
                        : 'style';
  return { type, scope };
}

/**
 * Parse the conventional-commit type from a PR title, after any leading
 * ticket-style prefix (`[CAN-1]`, `CAN-1`).
 */
export function parsePrType(title: string): PrImpactType {
  return parseConventional(title).type;
}

/**
 * Extract distinct uppercase ticket ids (`ABC-123`) from a PR title. Used both
 * for the linkage bonus and the cross-repo coordination bonus.
 */
export function extractTicketIds(title: string): string[] {
  const ids = new Set<string>();
  const matches = title.match(TICKET_ID_PATTERN);
  if (matches) {
    for (const id of matches) {
      ids.add(id.toUpperCase());
    }
  }
  return [...ids];
}

/** Soft-capped diff-size effort (`eff`) used by the base-point rules. */
export function computeEff(
  additions: number | null,
  deletions: number | null,
): number {
  const size = Math.max(0, (additions ?? 0) + (deletions ?? 0));
  const { effSoftCap, effOverflowRate } = IMPACT_WEIGHTS;
  return (
    Math.min(size, effSoftCap) +
    effOverflowRate * Math.max(0, size - effSoftCap)
  );
}

/** Turn-equivalent work units; tool calls modulate rather than dominate turns. */
export function computeAgentWorkUnits(row: LeaderboardAgentWorkRow): number {
  const weights = IMPACT_WEIGHTS.agentWork;
  const weightedTools =
    weights.mutatingWeight * Math.max(0, row.mutatingActions) +
    weights.orchestrationWeight * Math.max(0, row.orchestrationActions) +
    weights.readWeight * Math.max(0, row.readActions);
  return Math.max(0, row.agentTurns) + weights.toolUnitRate * weightedTools;
}

/** Soft-capped Impact bonus for primary agent-work units. */
export function agentWorkBonusForUnits(units: number): number {
  const safeUnits = Math.max(0, units);
  const { pointsPerUnit, unitSoftCap, overflowRate } = IMPACT_WEIGHTS.agentWork;
  return (
    pointsPerUnit *
    (Math.min(safeUnits, unitSoftCap) +
      overflowRate * Math.max(0, safeUnits - unitSoftCap))
  );
}

// ---------------------------------------------------------------------------
// Non-code delivery track (Cowork Work Entries).
// ---------------------------------------------------------------------------

/** Tier a Work Entry qualifies for; the highest applicable tier wins. */
export type DeliveryEntryTier = 'substantive' | 'engaged' | 'none';

/**
 * A bare UUID entry label. An un-renamed Work Entry syncs its raw entry id as
 * `branch_name`, and some hex UUIDs coincidentally match the ticket-id shape
 * (`abcdefab-1234-...`). Linkage must reward a deliberate user rename, never
 * the machine-generated fallback, so a whole-label UUID scores no linkage.
 */
const BARE_UUID_LABEL =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ticket ids in a Work Entry label, ignoring the un-renamed UUID fallback. */
export function deliveryLabelTicketIds(entryLabel: string): string[] {
  const trimmed = entryLabel.trim();
  if (BARE_UUID_LABEL.test(trimmed)) {
    return [];
  }
  return extractTicketIds(trimmed);
}

/**
 * Soft-capped artifact effort for a Work Entry, mirroring {@link computeEff}:
 * artifact actions up to `artifactSoftCap` count fully, the overflow is damped.
 */
export function computeArtifactEff(artifactActions: number): number {
  const actions = Math.max(0, artifactActions);
  const { artifactSoftCap, artifactOverflowRate } = IMPACT_WEIGHTS.delivery;
  return (
    Math.min(actions, artifactSoftCap) +
    artifactOverflowRate * Math.max(0, actions - artifactSoftCap)
  );
}

/**
 * Highest tier a Work Entry qualifies for. `substantive` requires real
 * artifact or external substance; `engaged` requires only a genuine multi-turn
 * conversation (pure-consultation work, which is real but small); anything
 * below the floor scores nothing at all, bonuses included.
 */
export function deliveryEntryTier(
  entry: LeaderboardDeliveryEntryRow,
): DeliveryEntryTier {
  const w = IMPACT_WEIGHTS.delivery;
  if (
    entry.artifactActions >= w.minArtifactActions ||
    entry.externalActions >= w.minExternalActions
  ) {
    return 'substantive';
  }
  if (entry.successTurns >= w.minSuccessTurns) {
    return 'engaged';
  }
  return 'none';
}

/**
 * Undamped points for one Work Entry (before the per-user entry soft cap).
 * The linkage and done bonuses apply only to an entry that already scored above
 * zero, mirroring the PR rule where a zero-base revert skips its linkage bonus.
 *
 * Both bonuses are additionally **proportional**: their combined value can never
 * exceed the entry's own measured substance. Unlike a merged PR — which requires
 * review and a merge by someone else — renaming an entry to contain a ticket id
 * and marking it done are self-attested, self-initiated, and free. Without this
 * cap a minimum-substance entry (3 artifact actions, `sizeTier` 0, `base` 0.25)
 * would earn 1.25, i.e. 5x its measured substance from two keystrokes, and the
 * "chat container can never outscore a shipped feature" invariant would hold
 * per-entry but not in aggregate — which is what actually orders the
 * leaderboard. Scaling the bonuses to substance keeps them meaningful for real
 * work (a large entry still earns them in full) while removing the leverage.
 * The per-entry ceiling is unchanged at 3.0: substance peaks at
 * `base + high + externalActionBonus` = 2.0, and the bonuses add at most 1.0.
 */
export function rawDeliveryPointsForEntry(
  entry: LeaderboardDeliveryEntryRow,
): number {
  const w = IMPACT_WEIGHTS.delivery;
  const tier = deliveryEntryTier(entry);
  if (tier === 'none') {
    return 0;
  }

  let substance: number;
  if (tier === 'substantive') {
    const artifactEff = computeArtifactEff(entry.artifactActions);
    const sizeTier =
      artifactEff > w.highArtifacts
        ? w.high
        : artifactEff > w.midArtifacts
          ? w.mid
          : 0;
    const externalBonus =
      entry.externalActions >= w.externalActionThreshold
        ? w.externalActionBonus
        : 0;
    substance = w.base + sizeTier + externalBonus;
  } else {
    substance = w.engaged;
  }

  let bonuses = 0;
  if (deliveryLabelTicketIds(entry.entryLabel).length > 0) {
    bonuses += w.linkageBonus;
  }
  if (entry.entryStatus === 'DONE') {
    bonuses += w.doneBonus;
  }
  return substance + Math.min(bonuses, substance);
}

/**
 * Per-entry delivery points for one user, after the entry-count soft cap.
 *
 * Creating a Work Entry is free, unlike opening a PR, so the entry *list* is
 * soft-capped the way diff size is: a user's scoring entries are ranked by raw
 * points desc (tiebreak `lastSuccessAt` desc, then `entryExternalId` for
 * determinism), the top `entrySoftCap` keep full value and the remainder is
 * multiplied by `entryOverflowRate`.
 *
 * The returned values are the single source of truth for the delivery track —
 * both {@link computeUserLeaderboard} and {@link computeUserImpactBuckets}
 * consume this map, so the table and the chart cannot disagree.
 */
export function perDeliveryImpactPoints(
  entries: LeaderboardDeliveryEntryRow[],
): Map<LeaderboardDeliveryEntryRow, number> {
  const { entrySoftCap, entryOverflowRate } = IMPACT_WEIGHTS.delivery;
  const scoring: { entry: LeaderboardDeliveryEntryRow; raw: number }[] = [];
  for (const entry of entries) {
    const raw = rawDeliveryPointsForEntry(entry);
    if (raw > 0) {
      scoring.push({ entry, raw });
    }
  }
  scoring.sort((a, b) => {
    if (b.raw !== a.raw) return b.raw - a.raw;
    const aMs = toMs(a.entry.lastSuccessAt) ?? 0;
    const bMs = toMs(b.entry.lastSuccessAt) ?? 0;
    if (bMs !== aMs) return bMs - aMs;
    return a.entry.entryExternalId.localeCompare(b.entry.entryExternalId);
  });

  const points = new Map<LeaderboardDeliveryEntryRow, number>();
  scoring.forEach(({ entry, raw }, index) => {
    points.set(entry, index < entrySoftCap ? raw : raw * entryOverflowRate);
  });
  return points;
}

/** Base points for a single merged PR (before linkage/cross-repo bonuses). */
export function basePointsFor(
  title: string,
  additions: number | null,
  deletions: number | null,
): number {
  const { type, scope } = parseConventional(title);
  const eff = computeEff(additions, deletions);
  const dels = deletions ?? 0;
  const w = IMPACT_WEIGHTS;
  switch (type) {
    case 'revert':
      return 0;
    case 'feat':
      if (eff > w.feat.highEff) return w.feat.high;
      if (eff > w.feat.midEff) return w.feat.mid;
      return w.feat.base;
    case 'fix':
      if (CRITICAL_FIX_PATTERN.test(title)) return w.fix.critical;
      if (eff > w.fix.largeEff) return w.fix.large;
      return w.fix.base;
    case 'refactor':
      if (dels > w.refactor.heavyDeleteThreshold) return w.refactor.heavyDelete;
      return w.refactor.base;
    case 'perf':
      return w.perf;
    case 'infra':
    case 'ci':
    case 'build':
      return w.infra;
    case 'chore':
      return scope === 'deps' ? w.infra : w.docsStyleChore;
    case 'test':
      return eff > w.test.largeEff ? w.test.large : w.test.base;
    case 'docs':
    case 'style':
      return w.docsStyleChore;
    case 'none':
      return w.none;
  }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Sentinel user key/label for PR/turn/plan rows with no resolvable actor. They
 * live in `@canopy/protocol/settings/digest-report` so the shared digest
 * report reads the same values; re-exported for existing callers.
 */
export { UNKNOWN_USER_KEY, UNKNOWN_USER_LABEL };

/** A merged-or-not PR row, keyed by author externalId (null => Unknown). */
export interface LeaderboardPullRequestRow {
  userExternalId: string | null;
  userName: string | null;
  title: string;
  state: PrStateValue;
  checkStatus: PrCheckStatusValue;
  reviewStatus: PrReviewStatusValue;
  hasConflicts: boolean;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  openedAt: Date | string | null;
  mergedAt: Date | string | null;
  repoId: string;
  /** Human-readable repository name and PR identity used by digest rendering. */
  repoName?: string;
  prNumber?: number;
  prUrl?: string;
}

/** Per-user transcript-turn usage totals, keyed by author externalId. */
export interface LeaderboardUsageRow {
  userExternalId: string | null;
  userName: string | null;
  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  turnCount: number;
  toolUseCount: number;
}

/**
 * One Cowork Work Entry with in-range activity, keyed by author externalId
 * (null => Unknown). Mirrors {@link LeaderboardPullRequestRow}: the delivery
 * track's per-unit input row.
 */
export interface LeaderboardDeliveryEntryRow {
  userExternalId: string | null;
  userName: string | null;
  entryExternalId: string;
  /** Synced entry label (`worktrees.branch_name`); ticket-linkage source. */
  entryLabel: string;
  /** `ACTIVE` | `DONE` | null. */
  entryStatus: string | null;
  successTurns: number;
  /** Latest SUCCESS turn start in range; the chart's delivery time anchor. */
  lastSuccessAt: Date | string;
  artifactActions: number;
  externalActions: number;
}

/** Per-user entity count (worktrees / plans / implemented plans). */
export interface LeaderboardCountRow {
  userExternalId: string | null;
  userName: string | null;
  count: number;
}

/** Per-user pipeline execution stats over completed runs in range. */
export interface LeaderboardPipelineStatsRow {
  userExternalId: string | null;
  userName: string | null;
  agentSteps: number;
  runs: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  distinctPipelines: number;
  retries: number;
  avgRunMs: number;
}

/** Per-user terminal primary-work turns and their scored tool-category buckets. */
export interface LeaderboardAgentWorkRow {
  userExternalId: string | null;
  userName: string | null;
  agentTurns: number;
  mutatingActions: number;
  orchestrationActions: number;
  readActions: number;
}

export interface LeaderboardInput {
  openedPrRows: LeaderboardPullRequestRow[];
  mergedPrRows: LeaderboardPullRequestRow[];
  usageRows: LeaderboardUsageRow[];
  worktreeCounts: LeaderboardCountRow[];
  planCounts: LeaderboardCountRow[];
  implementedPlanCounts: LeaderboardCountRow[];
  pipelineStats: LeaderboardPipelineStatsRow[];
  /** Required so every leaderboard surface scores the identical work cohort. */
  agentWork: LeaderboardAgentWorkRow[];
  /**
   * Cowork Work Entries with in-range activity. Required (not optional) so the
   * compiler forces every leaderboard surface — the team Statistics page *and*
   * the public profile — to supply them. A silent `?? []` on one surface is
   * exactly how the two definitions of Impact would drift apart.
   */
  deliveryEntries: LeaderboardDeliveryEntryRow[];
  /** Per-user Cowork shared-run counts in range; required for the same reason. */
  coworkSharedRunCounts: LeaderboardCountRow[];
}

interface UserAccumulator {
  userId: string | null;
  userName: string | null;
  openedPrs: LeaderboardPullRequestRow[];
  mergedPrs: LeaderboardPullRequestRow[];
  usage: LeaderboardUsageRow | null;
  worktreesCreated: number;
  plansCreated: number;
  plansImplemented: number;
  pipelineStats: LeaderboardPipelineStatsRow | null;
  agentWork: LeaderboardAgentWorkRow | null;
  deliveryEntries: LeaderboardDeliveryEntryRow[];
  coworkSharedRuns: number;
}

function keyFor(externalId: string | null): string {
  return externalId ?? UNKNOWN_USER_KEY;
}

function ensureAcc(
  byKey: Map<string, UserAccumulator>,
  externalId: string | null,
  userName: string | null,
): UserAccumulator {
  const key = keyFor(externalId);
  let acc = byKey.get(key);
  if (!acc) {
    acc = {
      userId: externalId,
      userName: externalId === null ? UNKNOWN_USER_LABEL : userName,
      openedPrs: [],
      mergedPrs: [],
      usage: null,
      worktreesCreated: 0,
      plansCreated: 0,
      plansImplemented: 0,
      pipelineStats: null,
      agentWork: null,
      deliveryEntries: [],
      coworkSharedRuns: 0,
    };
    byKey.set(key, acc);
  } else if (
    acc.userName === null &&
    userName !== null &&
    externalId !== null
  ) {
    acc.userName = userName;
  }
  return acc;
}

function toMs(value: Date | string | null): number | null {
  if (value === null) return null;
  const ms =
    value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

const DECIDED_CHECK_STATUSES: ReadonlySet<PrCheckStatusValue> = new Set([
  'passing',
  'failing',
]);

/** Per-user merged-PR cross-repo bonus: ticket spanning >= 2 distinct repos. */
function crossRepoBonusForUser(mergedPrs: LeaderboardPullRequestRow[]): number {
  // ticket id -> set of repoIds among this user's merged PRs.
  const repoIdsByTicket = new Map<string, Set<string>>();
  for (const pr of mergedPrs) {
    for (const ticket of extractTicketIds(pr.title)) {
      let set = repoIdsByTicket.get(ticket);
      if (!set) {
        set = new Set<string>();
        repoIdsByTicket.set(ticket, set);
      }
      set.add(pr.repoId);
    }
  }
  let bonus = 0;
  for (const pr of mergedPrs) {
    const qualifies = extractTicketIds(pr.title).some(
      (ticket) => (repoIdsByTicket.get(ticket)?.size ?? 0) >= 2,
    );
    if (qualifies) {
      bonus += IMPACT_WEIGHTS.crossRepoBonus;
    }
  }
  return bonus;
}

function computeRow(acc: UserAccumulator): TelemetryUserLeaderboardRow {
  const opened = acc.openedPrs;
  const merged = acc.mergedPrs;

  let prImpactRaw = 0;
  for (const pr of merged) {
    let pts = basePointsFor(pr.title, pr.additions, pr.deletions);
    // Reverts score 0 base points and are skipped for the linkage bonus. (The
    // cross-repo bonus is added unconditionally below, so a revert that shares
    // a ticket across repos still earns it.)
    if (pts > 0) {
      if (extractTicketIds(pr.title).length > 0) {
        pts += IMPACT_WEIGHTS.linkageBonus;
      }
    }
    prImpactRaw += pts;
  }
  prImpactRaw += crossRepoBonusForUser(merged);

  // Velocity.
  const prsCreated = opened.length;
  const prsMerged = merged.length;
  const prsOpen = opened.filter((pr) => pr.state === 'open').length;
  let linesChanged = 0;
  let changedFiles = 0;
  let sizeSum = 0;
  for (const pr of opened) {
    const size = (pr.additions ?? 0) + (pr.deletions ?? 0);
    linesChanged += size;
    changedFiles += pr.changedFiles ?? 0;
    sizeSum += size;
  }
  const avgPrSize = prsCreated > 0 ? sizeSum / prsCreated : 0;

  let cycleSum = 0;
  let cycleCount = 0;
  for (const pr of merged) {
    const opened = toMs(pr.openedAt);
    const mergedMs = toMs(pr.mergedAt);
    if (opened !== null && mergedMs !== null && mergedMs >= opened) {
      cycleSum += mergedMs - opened;
      cycleCount += 1;
    }
  }
  const avgCycleTimeMs = cycleCount > 0 ? Math.round(cycleSum / cycleCount) : 0;

  // Quality numerators/denominators.
  const checksPassing = opened.filter(
    (pr) => pr.checkStatus === 'passing',
  ).length;
  const checksDecided = opened.filter((pr) =>
    DECIDED_CHECK_STATUSES.has(pr.checkStatus),
  ).length;

  // Linkage.
  const prsWithTicket = opened.filter(
    (pr) => extractTicketIds(pr.title).length > 0,
  ).length;

  // Execution bonus (implemented plans, capped at merged PRs).
  const executionBonus =
    Math.min(acc.plansImplemented, prsMerged) *
    IMPACT_WEIGHTS.executionBonusPerPlan;

  // Declared pipeline steps remain a pipeline-shape statistic only.
  const pipeline = acc.pipelineStats;
  const pipelineAgentSteps = pipeline?.agentSteps ?? 0;

  // Primary terminal agent work stands alone and is not PR-capped.
  const agentWork = acc.agentWork;
  const agentTurns = agentWork?.agentTurns ?? 0;
  const agentWorkUnits = agentWork ? computeAgentWorkUnits(agentWork) : 0;
  const agentWorkBonus = agentWorkBonusForUnits(agentWorkUnits);

  // Non-code delivery track (Cowork Work Entries). The shared-run bonus is
  // capped at the user's scoring entry count so shares cannot be farmed
  // independently of the work they point at; with no scoring entry it is 0.
  const deliveryPoints = perDeliveryImpactPoints(acc.deliveryEntries);
  let deliveryEntryPoints = 0;
  let deliveryArtifacts = 0;
  let deliveryExternalActions = 0;
  let deliveryEntriesWithTicket = 0;
  let deliveryEntriesDone = 0;
  for (const [entry, pts] of deliveryPoints) {
    deliveryEntryPoints += pts;
    deliveryArtifacts += Math.max(0, entry.artifactActions);
    deliveryExternalActions += Math.max(0, entry.externalActions);
    if (deliveryLabelTicketIds(entry.entryLabel).length > 0) {
      deliveryEntriesWithTicket += 1;
    }
    if (entry.entryStatus === 'DONE') {
      deliveryEntriesDone += 1;
    }
  }
  const scoringEntryCount = deliveryPoints.size;
  const deliveryImpactRaw =
    deliveryEntryPoints +
    IMPACT_WEIGHTS.delivery.sharedRunBonus *
      Math.min(acc.coworkSharedRuns, scoringEntryCount);

  const impactScore = round1(
    prImpactRaw + deliveryImpactRaw + executionBonus + agentWorkBonus,
  );

  const usage = acc.usage;
  return {
    userId: acc.userId,
    userName: acc.userName,
    impactScore,
    prImpactRaw: round1(prImpactRaw),
    deliveryImpactRaw: round1(deliveryImpactRaw),
    executionBonus,
    agentWorkBonus,
    agentTurns,
    agentWorkUnits,
    totalCostUsd: usage?.totalCostUsd ?? 0,
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    cacheReadInputTokens: usage?.cacheReadInputTokens ?? 0,
    cacheCreationInputTokens: usage?.cacheCreationInputTokens ?? 0,
    turnCount: usage?.turnCount ?? 0,
    toolUseCount: usage?.toolUseCount ?? 0,
    worktreesCreated: acc.worktreesCreated,
    plansCreated: acc.plansCreated,
    plansImplemented: acc.plansImplemented,
    prsCreated,
    prsMerged,
    prsOpen,
    linesChanged,
    changedFiles,
    avgCycleTimeMs,
    checksPassing,
    checksDecided,
    avgPrSize: Math.round(avgPrSize),
    prsWithTicket,
    pipelineAgentSteps,
    pipelineRuns: pipeline?.runs ?? 0,
    pipelineRunsSucceeded: pipeline?.succeeded ?? 0,
    pipelineRunsFailed: pipeline?.failed ?? 0,
    pipelineRunsCancelled: pipeline?.cancelled ?? 0,
    pipelineDistinctPipelines: pipeline?.distinctPipelines ?? 0,
    pipelineRetries: pipeline?.retries ?? 0,
    pipelineAvgRunMs: pipeline?.avgRunMs ?? 0,
    deliveryEntries: scoringEntryCount,
    deliveryArtifacts,
    deliveryExternalActions,
    deliveryEntriesWithTicket,
    deliveryEntriesDone,
    deliverySharedRuns: acc.coworkSharedRuns,
  };
}

/**
 * Pure reducer: left-joins every per-user source over the union of user keys
 * and produces fully-computed leaderboard rows. Rows are returned sorted by
 * `impactScore` desc, then by `userName` for stable ordering. Null-actor rows
 * aggregate under a single "Unknown" sentinel.
 */
export function computeUserLeaderboard(
  input: LeaderboardInput,
): TelemetryUserLeaderboardRow[] {
  const byKey = new Map<string, UserAccumulator>();

  for (const pr of input.openedPrRows) {
    const acc = ensureAcc(byKey, pr.userExternalId, pr.userName);
    acc.openedPrs.push(pr);
  }
  for (const pr of input.mergedPrRows) {
    const acc = ensureAcc(byKey, pr.userExternalId, pr.userName);
    acc.mergedPrs.push(pr);
  }
  for (const usage of input.usageRows) {
    const acc = ensureAcc(byKey, usage.userExternalId, usage.userName);
    acc.usage = usage;
  }
  for (const row of input.worktreeCounts) {
    ensureAcc(byKey, row.userExternalId, row.userName).worktreesCreated +=
      row.count;
  }
  for (const row of input.planCounts) {
    ensureAcc(byKey, row.userExternalId, row.userName).plansCreated +=
      row.count;
  }
  for (const row of input.implementedPlanCounts) {
    ensureAcc(byKey, row.userExternalId, row.userName).plansImplemented +=
      row.count;
  }
  for (const row of input.pipelineStats) {
    ensureAcc(byKey, row.userExternalId, row.userName).pipelineStats = row;
  }
  for (const row of input.agentWork) {
    ensureAcc(byKey, row.userExternalId, row.userName).agentWork = row;
  }
  for (const entry of input.deliveryEntries) {
    ensureAcc(byKey, entry.userExternalId, entry.userName).deliveryEntries.push(
      entry,
    );
  }
  for (const row of input.coworkSharedRunCounts) {
    ensureAcc(byKey, row.userExternalId, row.userName).coworkSharedRuns +=
      row.count;
  }

  const rows = [...byKey.values()].map(computeRow);
  rows.sort((a, b) => {
    if (b.impactScore !== a.impactScore) {
      return b.impactScore - a.impactScore;
    }
    return (a.userName ?? '').localeCompare(b.userName ?? '');
  });
  return rows;
}

// ---------------------------------------------------------------------------
// Team Impact time series (bucketed per-person impact for the stacked chart).
// ---------------------------------------------------------------------------

/** Default count of charted people before the remainder folds into `Others`. */
export const DEFAULT_IMPACT_CHART_SERIES = 8;

/** Display label for the folded remainder beyond the charted top contributors. */
export const IMPACT_OTHERS_LABEL = 'Others';

/** Exact UTC bucket width (ms) per granularity; mirrors the chart's grid. */
const IMPACT_STEP_MS: Record<TelemetryTimeGranularity, number> = {
  hour: 3_600_000,
  day: 86_400_000,
  week: 604_800_000,
};

/** Truncate an instant to its UTC bucket start for the given granularity. */
function impactBucketStartIso(
  ms: number,
  granularity: TelemetryTimeGranularity,
): string {
  const step = IMPACT_STEP_MS[granularity];
  return new Date(Math.floor(ms / step) * step).toISOString();
}

/**
 * Per-merged-PR impact points for one user, matching the components of
 * `prImpactRaw`: base points + linkage bonus (gated on positive base, like the
 * leaderboard) + cross-repo bonus (per qualifying PR, ungated — mirroring
 * {@link crossRepoBonusForUser}). The summed values equal the user's
 * `prImpactRaw`, so scaling them up to `impactScore` distributes the execution
 * bonus proportionally across the user's PRs.
 */
function perPrImpactPoints(
  mergedPrs: LeaderboardPullRequestRow[],
): Map<LeaderboardPullRequestRow, number> {
  const points = new Map<LeaderboardPullRequestRow, number>();
  for (const pr of mergedPrs) {
    let pts = basePointsFor(pr.title, pr.additions, pr.deletions);
    if (pts > 0 && extractTicketIds(pr.title).length > 0) {
      pts += IMPACT_WEIGHTS.linkageBonus;
    }
    points.set(pr, pts);
  }

  // ticket id -> distinct repoIds among this user's merged PRs.
  const repoIdsByTicket = new Map<string, Set<string>>();
  for (const pr of mergedPrs) {
    for (const ticket of extractTicketIds(pr.title)) {
      let set = repoIdsByTicket.get(ticket);
      if (!set) {
        set = new Set<string>();
        repoIdsByTicket.set(ticket, set);
      }
      set.add(pr.repoId);
    }
  }
  for (const pr of mergedPrs) {
    const qualifies = extractTicketIds(pr.title).some(
      (ticket) => (repoIdsByTicket.get(ticket)?.size ?? 0) >= 2,
    );
    if (qualifies) {
      points.set(pr, (points.get(pr) ?? 0) + IMPACT_WEIGHTS.crossRepoBonus);
    }
  }
  return points;
}

function round2Impact(value: number): number {
  return Math.round(value * 100) / 100;
}

export interface UserImpactBucketsInput {
  /** Raw PR rows (same source as {@link computeUserLeaderboard}). */
  prRows: LeaderboardPullRequestRow[];
  /** Cowork delivery rows (same source as {@link computeUserLeaderboard}). */
  deliveryRows: LeaderboardDeliveryEntryRow[];
  /** The already-computed leaderboard rows (sorted by impact desc). */
  leaderboardRows: TelemetryUserLeaderboardRow[];
  granularity: TelemetryTimeGranularity;
  /** Max distinct people charted before the rest fold into `Others`. */
  maxSeries?: number;
}

/** One time-placeable unit of a person's impact: a merged PR or a Work Entry. */
interface ImpactAnchor {
  anchorMs: number;
  points: number;
}

/**
 * Bucket each person's leaderboard `impactScore` over time across two anchors:
 * merged PRs at their merge time, and scoring Cowork Work Entries at their last
 * in-range successful turn. A person's points-by-placeable-anchor are scaled by
 * `impactScore / Σ(placeable points)` so their bucket values sum back to their
 * headline score (the execution, agent-work and shared-run bonuses, plus any
 * impact from merged PRs that lack a `mergedAt` and cannot be placed in time,
 * ride along proportionally).
 *
 * A person with no placeable anchor at all — no timestamped merged PR and no
 * scoring Work Entry, e.g. impact earned solely from agent work or plan
 * execution — contributes nothing to the chart even though their leaderboard
 * `impactScore` is positive. That remaining gap (agent-work-only /
 * execution-only contributors) is a known limitation, asserted by the
 * "drops agent-work-only users" test, not a reconciliation bug.
 *
 * Beyond `maxSeries` people (ranked by leaderboard order), the remainder is
 * aggregated under a single `Others` series. Returned buckets are ordered with
 * the charted people first (leaderboard order) and `Others` last so the stacked
 * legend matches the table.
 */
export function computeUserImpactBuckets(
  input: UserImpactBucketsInput,
): TelemetryImpactBucket[] {
  const maxSeries = input.maxSeries ?? DEFAULT_IMPACT_CHART_SERIES;

  // Charted-person labels (leaderboard order) vs. the folded remainder.
  const labelForKey = new Map<string, string>();
  input.leaderboardRows.forEach((row, index) => {
    const key = keyFor(row.userId);
    labelForKey.set(
      key,
      index < maxSeries
        ? (row.userName ?? UNKNOWN_USER_LABEL)
        : IMPACT_OTHERS_LABEL,
    );
  });
  const scoreByKey = new Map<string, number>(
    input.leaderboardRows.map((row) => [keyFor(row.userId), row.impactScore]),
  );

  // Group merged PRs and Cowork delivery entries per user, then flatten both
  // into one placeable-anchor list so the scaling logic below is anchor-kind
  // agnostic and each person's buckets still sum to their `impactScore`.
  const mergedByKey = new Map<string, LeaderboardPullRequestRow[]>();
  for (const pr of input.prRows) {
    if (pr.state !== 'merged') continue;
    const key = keyFor(pr.userExternalId);
    const list = mergedByKey.get(key);
    if (list) {
      list.push(pr);
    } else {
      mergedByKey.set(key, [pr]);
    }
  }
  const deliveryByKey = new Map<string, LeaderboardDeliveryEntryRow[]>();
  for (const entry of input.deliveryRows) {
    const key = keyFor(entry.userExternalId);
    const list = deliveryByKey.get(key);
    if (list) {
      list.push(entry);
    } else {
      deliveryByKey.set(key, [entry]);
    }
  }

  const anchorsByKey = new Map<string, ImpactAnchor[]>();
  const pushAnchor = (key: string, anchor: ImpactAnchor): void => {
    const list = anchorsByKey.get(key);
    if (list) {
      list.push(anchor);
    } else {
      anchorsByKey.set(key, [anchor]);
    }
  };
  for (const [key, mergedPrs] of mergedByKey) {
    const points = perPrImpactPoints(mergedPrs);
    for (const pr of mergedPrs) {
      const mergedMs = toMs(pr.mergedAt);
      if (mergedMs === null) continue;
      pushAnchor(key, { anchorMs: mergedMs, points: points.get(pr) ?? 0 });
    }
  }
  for (const [key, entries] of deliveryByKey) {
    // Same dampened `entryPoints` the leaderboard scored with — the single
    // source of truth for the delivery track.
    for (const [entry, pts] of perDeliveryImpactPoints(entries)) {
      const anchorMs = toMs(entry.lastSuccessAt);
      if (anchorMs === null) continue;
      pushAnchor(key, { anchorMs, points: pts });
    }
  }

  // label -> bucketStartIso -> accumulated impact.
  const byLabel = new Map<string, Map<string, number>>();
  const addImpact = (label: string, bucket: string, value: number): void => {
    let buckets = byLabel.get(label);
    if (!buckets) {
      buckets = new Map<string, number>();
      byLabel.set(label, buckets);
    }
    buckets.set(bucket, (buckets.get(bucket) ?? 0) + value);
  };

  for (const [key, placeable] of anchorsByKey) {
    const impactScore = scoreByKey.get(key);
    const label = labelForKey.get(key);
    if (impactScore === undefined || !label || impactScore <= 0) continue;
    if (placeable.length === 0) continue;

    // Scale against the placeable anchors' own raw sum (not the full
    // prImpactRaw + deliveryImpactRaw), so the charted buckets reconcile to the
    // headline score even when some merged PRs lack a `mergedAt` and cannot be
    // placed in time. Any impact from those unplaceable PRs is absorbed
    // proportionally by the placeable buckets rather than silently dropped.
    const placeableRaw = placeable.reduce(
      (sum, anchor) => sum + anchor.points,
      0,
    );

    if (placeableRaw > 0) {
      const factor = impactScore / placeableRaw;
      for (const anchor of placeable) {
        const bucket = impactBucketStartIso(anchor.anchorMs, input.granularity);
        addImpact(label, bucket, anchor.points * factor);
      }
    } else {
      // Placeable anchors carry no points but impactScore is positive (e.g. an
      // execution bonus on zero-point reverts): spread it evenly across their
      // buckets.
      const buckets = new Set(
        placeable.map((anchor) =>
          impactBucketStartIso(anchor.anchorMs, input.granularity),
        ),
      );
      const share = impactScore / buckets.size;
      for (const bucket of buckets) {
        addImpact(label, bucket, share);
      }
    }
  }

  // Emit charted people first (leaderboard order), then Others last.
  const orderedLabels: string[] = [];
  for (const row of input.leaderboardRows) {
    const label = labelForKey.get(keyFor(row.userId));
    if (
      label &&
      label !== IMPACT_OTHERS_LABEL &&
      !orderedLabels.includes(label)
    ) {
      orderedLabels.push(label);
    }
  }
  if (byLabel.has(IMPACT_OTHERS_LABEL)) {
    orderedLabels.push(IMPACT_OTHERS_LABEL);
  }

  const result: TelemetryImpactBucket[] = [];
  for (const label of orderedLabels) {
    const buckets = byLabel.get(label);
    if (!buckets) continue;
    for (const [bucketStartIso, impact] of buckets) {
      const rounded = round2Impact(impact);
      if (rounded === 0) continue;
      result.push({ bucketStartIso, key: label, impactScore: rounded });
    }
  }
  return result;
}
