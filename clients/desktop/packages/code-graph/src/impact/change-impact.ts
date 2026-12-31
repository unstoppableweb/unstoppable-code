import {
  CODE_GRAPH_IMPACT_DEFAULT_DEPTH,
  CODE_GRAPH_IMPACT_MAX_NODES,
  codeGraphDerivedState,
  type CodeGraphRiskAssessment,
} from '../types/code-graph-tools';
import type { CodeGraphStore } from '../store/graph-store';
import type { CodeGraphQueryService } from '../query/queries';
import { getDiffRanges } from '../git/diff';
import { CODE_GRAPH_SECURITY_KEYWORD_PATTERN } from '../analysis/security-keywords';
import { mapRangesToSymbols, type ChangedSymbol } from './changed-symbols';
import {
  buildBeforeGraphForChanges,
  type BeforeGraphResult,
} from './before-graph';

export interface TestsForCache {
  get(qualifiedName: string): string[];
}

export function createTestsForCache(
  queries: CodeGraphQueryService,
  repoId: string,
): TestsForCache {
  const cache = new Map<string, string[]>();
  return {
    get(qualifiedName: string): string[] {
      const cached = cache.get(qualifiedName);
      if (cached !== undefined) {
        return cached;
      }
      const tests = queries.getTestsFor(qualifiedName, repoId);
      cache.set(qualifiedName, tests);
      return tests;
    },
  };
}

export interface SymbolDelta {
  added: ChangedSymbol[];
  removed: Array<{ qualifiedName: string; kind: string; filePath: string }>;
  signatureChanged: Array<{
    qualifiedName: string;
    before: string | null;
    after: string | null;
  }>;
}

export function computeSymbolDelta(input: {
  changed: readonly ChangedSymbol[];
  before: BeforeGraphResult;
  store: CodeGraphStore;
  repoId: string;
}): SymbolDelta {
  const added: ChangedSymbol[] = [];
  const signatureChanged: SymbolDelta['signatureChanged'] = [];

  for (const symbol of input.changed) {
    const beforeSymbol = input.before.symbols.get(symbol.qualifiedName);
    if (beforeSymbol === undefined) {
      added.push(symbol);
      continue;
    }
    const currentRecord = input.store.getSymbolByQualifiedName(
      symbol.qualifiedName,
      input.repoId,
    );
    const afterSignature =
      currentRecord === null ? null : currentRecord.signature;
    if (beforeSymbol.signature !== afterSignature) {
      signatureChanged.push({
        qualifiedName: symbol.qualifiedName,
        before: beforeSymbol.signature,
        after: afterSignature,
      });
    }
  }

  const removed: SymbolDelta['removed'] = [];
  for (const [qualifiedName, beforeSymbol] of Array.from(
    input.before.symbols.entries(),
  )) {
    const currentRecord = input.store.getSymbolByQualifiedName(
      qualifiedName,
      input.repoId,
    );
    if (currentRecord === null) {
      removed.push({
        qualifiedName,
        kind: beforeSymbol.kind,
        filePath: beforeSymbol.filePath,
      });
    }
  }

  return { added, removed, signatureChanged };
}

export type RiskAssessment = CodeGraphRiskAssessment;

interface SymbolRiskBreakdown {
  qualifiedName: string;
  kind: string;
  filePath: string;
  score: number;
  reasons: string[];
}

const RISK_UNTESTED_KINDS = new Set<string>(['function', 'method', 'class']);

const RISK_UNTESTED_WEIGHT = 0.3;
const RISK_TESTED_WEIGHT = 0.05;
const RISK_SECURITY_KEYWORD_WEIGHT = 0.2;
const RISK_FAN_IN_DIVISOR = 20;
const RISK_FAN_IN_CAP = 0.1;
const RISK_FLOW_PARTICIPATION_CAP = 0.25;
const RISK_COMMUNITY_CROSSING_WEIGHT = 0.05;
const RISK_COMMUNITY_CROSSING_CAP = 0.15;
const RISK_FLOW_QUERY_LIMIT = 1000;
const RISK_SCORE_CAP = 1;
const RISK_REASON_ROUND_PLACES = 1000;

export const CHANGE_IMPACT_MAX_RISK_REASONS = 10;

const RISK_FORMULA =
  'score(symbol) = min(1, untested + securityKeyword + fanIn + ' +
  'flowParticipation + communityCrossing), where untested = +0.30 when a ' +
  'function/method/class has zero TESTED_BY edges else +0.05 when tested ' +
  '(Phase 4 simplification — binary, no gradient by test count yet), ' +
  'securityKeyword = +0.20 when the qualified name/path matches ' +
  '/auth|token|crypt|secret|password|sql|exec|permission|sandbox/i, ' +
  'fanIn (fan-in) = min(callerCount / 20, 0.10), flowParticipation = ' +
  'min(sum of criticality over every flow containing the symbol, 0.25), ' +
  'communityCrossing = min(0.05 * cross-community caller count, 0.15); ' +
  'overall score = max(score(symbol)) across every changed + removed ' +
  'symbol. Per-symbol ceiling: 0.30 + 0.20 + 0.10 + 0.25 + 0.15 = 1.00, so ' +
  'the high (>=0.70) and critical (>=0.85) levels are reachable.';

const RISK_FORMULA_DERIVED_ABSENT_NOTE =
  'derived analyses not computed — flow/community terms inactive';

const RISK_FORMULA_DERIVED_STALE_NOTE =
  'derived analyses stale — flow/community terms use the analysis of an earlier build until the current one completes';
const RISK_STALE_INPUTS: NonNullable<RiskAssessment['staleInputs']> = [
  'flowParticipation',
  'communityCrossing',
];

function roundScore(value: number): number {
  return (
    Math.round(value * RISK_REASON_ROUND_PLACES) / RISK_REASON_ROUND_PLACES
  );
}

function compareQualifiedName(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function scoreCoverageComponent(
  symbol: { qualifiedName: string; kind: string },
  store: CodeGraphStore,
  testsFor: TestsForCache,
  repoId: string,
): { score: number; reason: string } | null {
  if (!RISK_UNTESTED_KINDS.has(symbol.kind)) {
    return null;
  }
  const record = store.getSymbolByQualifiedName(symbol.qualifiedName, repoId);
  if (record !== null && record.isTest) {
    return null;
  }
  const testCount = testsFor.get(symbol.qualifiedName).length;
  if (testCount === 0) {
    return { score: RISK_UNTESTED_WEIGHT, reason: 'untested (+0.30)' };
  }
  return {
    score: RISK_TESTED_WEIGHT,
    reason: `tested by ${testCount} test file(s) (+0.05)`,
  };
}

function scoreSecurityKeywordComponent(symbol: {
  qualifiedName: string;
}): { score: number; reason: string } | null {
  if (!CODE_GRAPH_SECURITY_KEYWORD_PATTERN.test(symbol.qualifiedName)) {
    return null;
  }
  return {
    score: RISK_SECURITY_KEYWORD_WEIGHT,
    reason: 'security-sensitive name/path (+0.20)',
  };
}

function scoreFanInComponent(
  symbol: { qualifiedName: string },
  queries: CodeGraphQueryService,
  repoId: string,
): { score: number; reason: string } | null {
  const callerCount = queries.getCallers(symbol.qualifiedName, repoId).length;
  const score = Math.min(callerCount / RISK_FAN_IN_DIVISOR, RISK_FAN_IN_CAP);
  if (score <= 0) {
    return null;
  }
  return {
    score,
    reason: `fan-in: ${callerCount} caller(s) (+${score.toFixed(2)})`,
  };
}

function scoreFlowParticipationComponent(
  symbol: { qualifiedName: string },
  queries: CodeGraphQueryService,
  repoId: string,
): { score: number; reason: string } | null {
  const flows = queries.listFlowsForSymbol(
    symbol.qualifiedName,
    repoId,
    RISK_FLOW_QUERY_LIMIT,
  );
  if (flows.length === 0) {
    return null;
  }
  const totalCriticality = flows.reduce(
    (sum, flow) => sum + flow.criticality,
    0,
  );
  const score = Math.min(totalCriticality, RISK_FLOW_PARTICIPATION_CAP);
  if (score <= 0) {
    return null;
  }
  return {
    score,
    reason: `in ${flows.length} ${flows.length === 1 ? 'flow' : 'flows'} (+${score.toFixed(2)})`,
  };
}

function scoreCommunityCrossingComponent(
  symbol: { qualifiedName: string },
  queries: CodeGraphQueryService,
  repoId: string,
): { score: number; reason: string } | null {
  const count = queries.countCrossCommunityCallers(
    symbol.qualifiedName,
    repoId,
  );
  if (count === 0) {
    return null;
  }
  const score = Math.min(
    count * RISK_COMMUNITY_CROSSING_WEIGHT,
    RISK_COMMUNITY_CROSSING_CAP,
  );
  return {
    score,
    reason: `${count} cross-community ${count === 1 ? 'caller' : 'callers'} (+${score.toFixed(2)})`,
  };
}

function scoreSymbol(
  symbol: { qualifiedName: string; kind: string; filePath: string },
  store: CodeGraphStore,
  queries: CodeGraphQueryService,
  testsFor: TestsForCache,
  repoId: string,
  includeGraphComponents: boolean,
  derivedComputed: boolean,
): SymbolRiskBreakdown {
  const components = includeGraphComponents
    ? [
        scoreCoverageComponent(symbol, store, testsFor, repoId),
        scoreSecurityKeywordComponent(symbol),
        scoreFanInComponent(symbol, queries, repoId),
        ...(derivedComputed
          ? [
              scoreFlowParticipationComponent(symbol, queries, repoId),
              scoreCommunityCrossingComponent(symbol, queries, repoId),
            ]
          : []),
      ]
    : [scoreSecurityKeywordComponent(symbol)];

  let rawScore = 0;
  const reasons: string[] = [];
  for (const component of components) {
    if (component === null) {
      continue;
    }
    rawScore += component.score;
    reasons.push(component.reason);
  }

  return {
    qualifiedName: symbol.qualifiedName,
    kind: symbol.kind,
    filePath: symbol.filePath,
    score: Math.min(roundScore(rawScore), RISK_SCORE_CAP),
    reasons,
  };
}

interface RiskBreakdownsResult {
  breakdowns: SymbolRiskBreakdown[];
  derivedComputed: boolean;
  derivedStale: boolean;
}

function computeRiskBreakdowns(input: {
  store: CodeGraphStore;
  repoId: string;
  delta: SymbolDelta;
  changed: readonly ChangedSymbol[];
  queries: CodeGraphQueryService;
  testsFor: TestsForCache;
}): RiskBreakdownsResult {
  const derivedStats = input.store.getDerivedStats(input.repoId);
  const derivedComputed =
    derivedStats.communityCount > 0 || derivedStats.flowCount > 0;
  const derivedStale =
    codeGraphDerivedState({
      ...input.store.getDerivedFreshness(),
      ...derivedStats,
    }) === 'stale';

  const breakdowns: SymbolRiskBreakdown[] = [];
  for (const symbol of input.changed) {
    breakdowns.push(
      scoreSymbol(
        symbol,
        input.store,
        input.queries,
        input.testsFor,
        input.repoId,
        true,
        derivedComputed,
      ),
    );
  }
  for (const symbol of input.delta.removed) {
    breakdowns.push(
      scoreSymbol(
        symbol,
        input.store,
        input.queries,
        input.testsFor,
        input.repoId,
        false,
        derivedComputed,
      ),
    );
  }
  return { breakdowns, derivedComputed, derivedStale };
}

export function changeRiskLevelForScore(
  score: number,
): RiskAssessment['level'] {
  if (score < 0.4) {
    return 'low';
  }
  if (score < 0.7) {
    return 'medium';
  }
  if (score < 0.85) {
    return 'high';
  }
  return 'critical';
}

function aggregateRisk(
  breakdowns: readonly SymbolRiskBreakdown[],
  derivedComputed: boolean,
  derivedStale: boolean,
): RiskAssessment {
  let overallScore = 0;
  for (const breakdown of breakdowns) {
    overallScore = Math.max(overallScore, breakdown.score);
  }

  const reasons = breakdowns
    .filter((breakdown) => breakdown.score > 0)
    .slice()
    .sort(
      (a, b) =>
        b.score - a.score ||
        compareQualifiedName(a.qualifiedName, b.qualifiedName),
    )
    .slice(0, CHANGE_IMPACT_MAX_RISK_REASONS)
    .map(
      (breakdown) =>
        `${breakdown.qualifiedName}: ${breakdown.reasons.join(', ')} (score ${breakdown.score.toFixed(2)})`,
    );

  return {
    score: overallScore,
    level: changeRiskLevelForScore(overallScore),
    reasons,
    formula: !derivedComputed
      ? `${RISK_FORMULA} Note: ${RISK_FORMULA_DERIVED_ABSENT_NOTE}.`
      : derivedStale
        ? `${RISK_FORMULA} Note: ${RISK_FORMULA_DERIVED_STALE_NOTE}.`
        : RISK_FORMULA,
    ...(derivedComputed && derivedStale
      ? { staleInputs: [...RISK_STALE_INPUTS] }
      : {}),
  };
}

export interface ChangeImpactHit {
  qualifiedName: string;
  kind: string;
  filePath: string;
  depth: number;
}

export const CHANGE_IMPACT_MAX_IMPACTED_TESTS = 50;
export const CHANGE_IMPACT_MAX_IMPACTED_FILES = 100;
export const CHANGE_IMPACT_MAX_TEST_GAPS = 50;
export const CHANGE_IMPACT_MAX_REVIEW_PRIORITIES = 10;

export const CHANGE_IMPACT_MAX_SEEDS = 200;

export function impactSeedQualifiedNames(
  delta: SymbolDelta,
  changed: readonly ChangedSymbol[],
): { seeds: string[]; truncated: boolean } {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const pushGroup = (names: readonly string[]): void => {
    for (const name of [...names].sort(compareQualifiedName)) {
      if (!seen.has(name)) {
        seen.add(name);
        ordered.push(name);
      }
    }
  };
  pushGroup(delta.added.map((symbol) => symbol.qualifiedName));
  pushGroup(delta.signatureChanged.map((symbol) => symbol.qualifiedName));
  pushGroup(
    changed
      .filter((symbol) => symbol.changeKind === 'modified')
      .map((symbol) => symbol.qualifiedName),
  );
  return {
    seeds: ordered.slice(0, CHANGE_IMPACT_MAX_SEEDS),
    truncated: ordered.length > CHANGE_IMPACT_MAX_SEEDS,
  };
}

export function computeChangeImpactRadius(input: {
  queries: CodeGraphQueryService;
  repoId: string;
  seedQualifiedNames: readonly string[];
  maxDepth?: number;
  maxNodes?: number;
}): { impacted: ChangeImpactHit[]; truncated: boolean } {
  return input.queries.getMultiSeedImpactRadius(
    input.seedQualifiedNames,
    {
      maxDepth: input.maxDepth ?? CODE_GRAPH_IMPACT_DEFAULT_DEPTH,
      maxNodes: input.maxNodes ?? CODE_GRAPH_IMPACT_MAX_NODES,
    },
    input.repoId,
  );
}

export function computeImpactedTests(input: {
  queries: CodeGraphQueryService;
  repoId: string;
  changed: readonly ChangedSymbol[];
  maxTests?: number;
  testsFor?: TestsForCache;
}): { impactedTests: string[]; truncated: boolean } {
  const testsFor =
    input.testsFor ?? createTestsForCache(input.queries, input.repoId);
  const maxTests = input.maxTests ?? CHANGE_IMPACT_MAX_IMPACTED_TESTS;
  const seen = new Set<string>();
  for (const symbol of input.changed) {
    for (const test of testsFor.get(symbol.qualifiedName)) {
      seen.add(test);
    }
  }
  const all = Array.from(seen).sort();
  const truncated = all.length > maxTests;
  return { impactedTests: all.slice(0, maxTests), truncated };
}

export interface TestGapSymbol {
  qualifiedName: string;
  kind: string;
  filePath: string;
}

const TEST_GAP_KINDS = new Set<string>(['function', 'method']);

export function findTestGaps(input: {
  store: CodeGraphStore;
  queries: CodeGraphQueryService;
  repoId: string;
  changed: readonly ChangedSymbol[];
  maxGaps?: number;
  testsFor?: TestsForCache;
}): { testGaps: TestGapSymbol[]; truncated: boolean } {
  const testsFor =
    input.testsFor ?? createTestsForCache(input.queries, input.repoId);
  const maxGaps = input.maxGaps ?? CHANGE_IMPACT_MAX_TEST_GAPS;
  const gaps: TestGapSymbol[] = [];
  for (const symbol of input.changed) {
    if (!TEST_GAP_KINDS.has(symbol.kind)) {
      continue;
    }
    const record = input.store.getSymbolByQualifiedName(
      symbol.qualifiedName,
      input.repoId,
    );
    if (record !== null && record.isTest) {
      continue;
    }
    if (testsFor.get(symbol.qualifiedName).length > 0) {
      continue;
    }
    gaps.push({
      qualifiedName: symbol.qualifiedName,
      kind: symbol.kind,
      filePath: symbol.filePath,
    });
  }
  const truncated = gaps.length > maxGaps;
  return { testGaps: gaps.slice(0, maxGaps), truncated };
}

export interface ChangeReviewContext {
  changedSymbols: Array<{
    qualifiedName: string;
    kind: string;
    filePath: string;
    changeKind: ChangedSymbol['changeKind'];
    riskScore: number;
    riskReasons: string[];
  }>;
  impactedFiles: string[];
  impactedFilesTruncated: boolean;
  testGaps: TestGapSymbol[];
  testGapsTruncated: boolean;
  reviewPriorities: Array<{ qualifiedName: string; score: number }>;
  reviewPrioritiesTruncated: boolean;
}

export interface ChangeImpactReport {
  repoId: string;
  baseRef: string;
  changed: ChangedSymbol[];
  unmatchedFiles: string[];
  delta: SymbolDelta;
  risk: RiskAssessment;
  impacted: ChangeImpactHit[];
  impactTruncated: boolean;
  impactSeedsTruncated: boolean;
  impactedTests: string[];
  impactedTestsTruncated: boolean;
  beforeGraph: { filesBuilt: number; filesSkipped: number };
  reviewContext: ChangeReviewContext;
}

function buildChangedSymbolsReview(
  changed: readonly ChangedSymbol[],
  breakdownByName: ReadonlyMap<string, SymbolRiskBreakdown>,
): ChangeReviewContext['changedSymbols'] {
  return changed.map((symbol) => {
    const breakdown = breakdownByName.get(symbol.qualifiedName);
    return {
      qualifiedName: symbol.qualifiedName,
      kind: symbol.kind,
      filePath: symbol.filePath,
      changeKind: symbol.changeKind,
      riskScore: breakdown?.score ?? 0,
      riskReasons: breakdown?.reasons ?? [],
    };
  });
}

function dedupeImpactedFiles(
  impacted: readonly ChangeImpactHit[],
  maxFiles: number,
): { files: string[]; truncated: boolean } {
  const seen = new Set<string>();
  for (const hit of impacted) {
    seen.add(hit.filePath);
  }
  const files = Array.from(seen).sort();
  const truncated = files.length > maxFiles;
  return { files: files.slice(0, maxFiles), truncated };
}

function topReviewPriorities(
  breakdowns: readonly SymbolRiskBreakdown[],
  maxPriorities: number,
): {
  priorities: Array<{ qualifiedName: string; score: number }>;
  truncated: boolean;
} {
  const sorted = [...breakdowns].sort(
    (a, b) =>
      b.score - a.score ||
      compareQualifiedName(a.qualifiedName, b.qualifiedName),
  );
  const truncated = sorted.length > maxPriorities;
  return {
    priorities: sorted.slice(0, maxPriorities).map((breakdown) => ({
      qualifiedName: breakdown.qualifiedName,
      score: breakdown.score,
    })),
    truncated,
  };
}

function buildReviewContext(input: {
  store: CodeGraphStore;
  queries: CodeGraphQueryService;
  repoId: string;
  changed: readonly ChangedSymbol[];
  impacted: readonly ChangeImpactHit[];
  breakdowns: readonly SymbolRiskBreakdown[];
  testsFor: TestsForCache;
}): ChangeReviewContext {
  const breakdownByName = new Map(
    input.breakdowns.map((breakdown) => [breakdown.qualifiedName, breakdown]),
  );
  const changedSymbols = buildChangedSymbolsReview(
    input.changed,
    breakdownByName,
  );
  const { files: impactedFiles, truncated: impactedFilesTruncated } =
    dedupeImpactedFiles(input.impacted, CHANGE_IMPACT_MAX_IMPACTED_FILES);
  const { testGaps, truncated: testGapsTruncated } = findTestGaps({
    store: input.store,
    queries: input.queries,
    repoId: input.repoId,
    changed: input.changed,
    testsFor: input.testsFor,
  });
  const { priorities: reviewPriorities, truncated: reviewPrioritiesTruncated } =
    topReviewPriorities(input.breakdowns, CHANGE_IMPACT_MAX_REVIEW_PRIORITIES);

  return {
    changedSymbols,
    impactedFiles,
    impactedFilesTruncated,
    testGaps,
    testGapsTruncated,
    reviewPriorities,
    reviewPrioritiesTruncated,
  };
}

export async function assembleChangeImpact(input: {
  store: CodeGraphStore;
  queries: CodeGraphQueryService;
  repoId: string;
  rootPath: string;
  baseRef: string;
  maxDepth?: number;
  resourcesDir?: string;
  cachePath?: string;
}): Promise<ChangeImpactReport> {
  const diffChanges = await getDiffRanges(input.rootPath, input.baseRef);
  const { changed, unmatchedFiles } = mapRangesToSymbols({
    store: input.store,
    repoId: input.repoId,
    changes: diffChanges,
  });

  const beforeGraphInput: Parameters<typeof buildBeforeGraphForChanges>[0] = {
    rootPath: input.rootPath,
    repoId: input.repoId,
    baseRef: input.baseRef,
    changes: diffChanges,
    cachePath: input.cachePath,
  };
  if (input.resourcesDir !== undefined) {
    beforeGraphInput.resourcesDir = input.resourcesDir;
  }
  const before = await buildBeforeGraphForChanges(beforeGraphInput);

  const testsFor = createTestsForCache(input.queries, input.repoId);

  const delta = computeSymbolDelta({
    changed,
    before,
    store: input.store,
    repoId: input.repoId,
  });

  const { breakdowns, derivedComputed, derivedStale } = computeRiskBreakdowns({
    store: input.store,
    repoId: input.repoId,
    delta,
    changed,
    queries: input.queries,
    testsFor,
  });
  const risk = aggregateRisk(breakdowns, derivedComputed, derivedStale);

  const { seeds: seedQualifiedNames, truncated: impactSeedsTruncated } =
    impactSeedQualifiedNames(delta, changed);
  const { impacted, truncated: impactTruncated } = computeChangeImpactRadius({
    queries: input.queries,
    repoId: input.repoId,
    seedQualifiedNames,
    maxDepth: input.maxDepth,
  });

  const { impactedTests, truncated: impactedTestsTruncated } =
    computeImpactedTests({
      queries: input.queries,
      repoId: input.repoId,
      changed,
      testsFor,
    });

  const reviewContext = buildReviewContext({
    store: input.store,
    queries: input.queries,
    repoId: input.repoId,
    changed,
    impacted,
    breakdowns,
    testsFor,
  });

  return {
    repoId: input.repoId,
    baseRef: input.baseRef,
    changed,
    unmatchedFiles,
    delta,
    risk,
    impacted,
    impactTruncated,
    impactSeedsTruncated,
    impactedTests,
    impactedTestsTruncated,
    beforeGraph: {
      filesBuilt: before.filesBuilt,
      filesSkipped: before.filesSkipped,
    },
    reviewContext,
  };
}
