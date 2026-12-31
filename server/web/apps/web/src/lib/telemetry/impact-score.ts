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

export const IMPACT_WEIGHTS = {
  effSoftCap: 1000,
  effOverflowRate: 0.25,

  feat: { highEff: 500, high: 6, midEff: 150, mid: 3, base: 2 },
  fix: { critical: 4, largeEff: 200, large: 3, base: 2 },
  refactor: { heavyDeleteThreshold: 200, heavyDelete: 5, base: 2 },
  perf: 3,
  infra: 2,
  test: { largeEff: 150, large: 2, base: 1 },
  docsStyleChore: 0.5,
  none: 1,

  linkageBonus: 0.5,
  crossRepoBonus: 1.0,

  executionBonusPerPlan: 1.0,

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

const CRITICAL_FIX_PATTERN = /critical|hotfix|incident|urgent|production/i;

const TICKET_ID_PATTERN = /[A-Z]+-\d+/gi;

const CONVENTIONAL_PREFIX = /^([a-z]+)(?:\(([^)]*)\))?!?:/;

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

function stripTicketPrefix(title: string): string {
  return title.replace(TICKET_TITLE_PREFIX, '');
}

function parseConventional(title: string): ConventionalParts {
  const trimmed = stripTicketPrefix(title).trim().toLowerCase();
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

export function parsePrType(title: string): PrImpactType {
  return parseConventional(title).type;
}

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

export function computeAgentWorkUnits(row: LeaderboardAgentWorkRow): number {
  const weights = IMPACT_WEIGHTS.agentWork;
  const weightedTools =
    weights.mutatingWeight * Math.max(0, row.mutatingActions) +
    weights.orchestrationWeight * Math.max(0, row.orchestrationActions) +
    weights.readWeight * Math.max(0, row.readActions);
  return Math.max(0, row.agentTurns) + weights.toolUnitRate * weightedTools;
}

export function agentWorkBonusForUnits(units: number): number {
  const safeUnits = Math.max(0, units);
  const { pointsPerUnit, unitSoftCap, overflowRate } = IMPACT_WEIGHTS.agentWork;
  return (
    pointsPerUnit *
    (Math.min(safeUnits, unitSoftCap) +
      overflowRate * Math.max(0, safeUnits - unitSoftCap))
  );
}

export type DeliveryEntryTier = 'substantive' | 'engaged' | 'none';

const BARE_UUID_LABEL =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function deliveryLabelTicketIds(entryLabel: string): string[] {
  const trimmed = entryLabel.trim();
  if (BARE_UUID_LABEL.test(trimmed)) {
    return [];
  }
  return extractTicketIds(trimmed);
}

export function computeArtifactEff(artifactActions: number): number {
  const actions = Math.max(0, artifactActions);
  const { artifactSoftCap, artifactOverflowRate } = IMPACT_WEIGHTS.delivery;
  return (
    Math.min(actions, artifactSoftCap) +
    artifactOverflowRate * Math.max(0, actions - artifactSoftCap)
  );
}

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

export { UNKNOWN_USER_KEY, UNKNOWN_USER_LABEL };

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
  repoName?: string;
  prNumber?: number;
  prUrl?: string;
}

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

export interface LeaderboardDeliveryEntryRow {
  userExternalId: string | null;
  userName: string | null;
  entryExternalId: string;
  entryLabel: string;
  entryStatus: string | null;
  successTurns: number;
  lastSuccessAt: Date | string;
  artifactActions: number;
  externalActions: number;
}

export interface LeaderboardCountRow {
  userExternalId: string | null;
  userName: string | null;
  count: number;
}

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
  agentWork: LeaderboardAgentWorkRow[];
  deliveryEntries: LeaderboardDeliveryEntryRow[];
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

function crossRepoBonusForUser(mergedPrs: LeaderboardPullRequestRow[]): number {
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
    if (pts > 0) {
      if (extractTicketIds(pr.title).length > 0) {
        pts += IMPACT_WEIGHTS.linkageBonus;
      }
    }
    prImpactRaw += pts;
  }
  prImpactRaw += crossRepoBonusForUser(merged);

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

  const checksPassing = opened.filter(
    (pr) => pr.checkStatus === 'passing',
  ).length;
  const checksDecided = opened.filter((pr) =>
    DECIDED_CHECK_STATUSES.has(pr.checkStatus),
  ).length;

  const prsWithTicket = opened.filter(
    (pr) => extractTicketIds(pr.title).length > 0,
  ).length;

  const executionBonus =
    Math.min(acc.plansImplemented, prsMerged) *
    IMPACT_WEIGHTS.executionBonusPerPlan;

  const pipeline = acc.pipelineStats;
  const pipelineAgentSteps = pipeline?.agentSteps ?? 0;

  const agentWork = acc.agentWork;
  const agentTurns = agentWork?.agentTurns ?? 0;
  const agentWorkUnits = agentWork ? computeAgentWorkUnits(agentWork) : 0;
  const agentWorkBonus = agentWorkBonusForUnits(agentWorkUnits);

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

export const DEFAULT_IMPACT_CHART_SERIES = 8;

export const IMPACT_OTHERS_LABEL = 'Others';

const IMPACT_STEP_MS: Record<TelemetryTimeGranularity, number> = {
  hour: 3_600_000,
  day: 86_400_000,
  week: 604_800_000,
};

function impactBucketStartIso(
  ms: number,
  granularity: TelemetryTimeGranularity,
): string {
  const step = IMPACT_STEP_MS[granularity];
  return new Date(Math.floor(ms / step) * step).toISOString();
}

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
  prRows: LeaderboardPullRequestRow[];
  deliveryRows: LeaderboardDeliveryEntryRow[];
  leaderboardRows: TelemetryUserLeaderboardRow[];
  granularity: TelemetryTimeGranularity;
  maxSeries?: number;
}

interface ImpactAnchor {
  anchorMs: number;
  points: number;
}

export function computeUserImpactBuckets(
  input: UserImpactBucketsInput,
): TelemetryImpactBucket[] {
  const maxSeries = input.maxSeries ?? DEFAULT_IMPACT_CHART_SERIES;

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
    for (const [entry, pts] of perDeliveryImpactPoints(entries)) {
      const anchorMs = toMs(entry.lastSuccessAt);
      if (anchorMs === null) continue;
      pushAnchor(key, { anchorMs, points: pts });
    }
  }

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
