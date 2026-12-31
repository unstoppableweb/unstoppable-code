import type {
  CodeGraphBuildState,
  CodeGraphReadFailure,
  CodeGraphSnapshotState,
} from '@canopy/protocol/code-graph-state';
import type {
  CodeGraphConfidenceTier,
  CodeGraphDiagnostics,
  CodeGraphDerivedRepoStats,
  CodeGraphEdgeKind,
  CodeGraphParseStatus,
  CodeGraphSymbolKind,
} from './code-graph';

export type {
  CodeGraphBuildState,
  CodeGraphReadFailure,
  CodeGraphSnapshotState,
} from '@canopy/protocol/code-graph-state';

export type CodeGraphDetailLevel = 'minimal' | 'standard';

export const CODE_GRAPH_TOOL_MAX_RESULTS = 50;
export const CODE_GRAPH_TOOL_DEFAULT_RESULTS = 20;
export const CODE_GRAPH_IMPACT_MAX_DEPTH = 4;
export const CODE_GRAPH_IMPACT_DEFAULT_DEPTH = 2;
export const CODE_GRAPH_IMPACT_MAX_NODES = 500;
export const CODE_GRAPH_IMPACT_DEFAULT_NODES = 200;

export const CODE_GRAPH_QUERY_MODES = [
  'call-path',
  'relationship-path',
  'callers',
  'callees',
  'importers',
  'imports',
  'children',
  'tests-for',
  'file-summary',
  'docs-for',
  'rationale-for',
  'scripts-for-file',
  'ipc-channel',
  'communities',
  'flows',
  'hubs',
] as const;
export type CodeGraphQueryMode = (typeof CODE_GRAPH_QUERY_MODES)[number];

export const CODE_GRAPH_DERIVED_NONE_NOTE = 'derived: none';

export const CODE_GRAPH_DERIVED_STALE_NOTE = 'derived: stale';

export type CodeGraphDerivedState = 'current' | 'stale' | 'none';

export function codeGraphDerivedState(input: {
  lastBuildAt: number | null;
  derivedAt: number | null;
  communityCount: number;
  flowCount: number;
}): CodeGraphDerivedState {
  if (input.derivedAt !== null) return 'current';
  return input.lastBuildAt !== null &&
    (input.communityCount > 0 || input.flowCount > 0)
    ? 'stale'
    : 'none';
}

export const CODE_GRAPH_TARGETLESS_QUERY_MODES = [
  'communities',
  'hubs',
] as const;

export function codeGraphQueryModeRequiresTarget(
  mode: CodeGraphQueryMode,
): boolean {
  if (mode === 'flows') {
    return false;
  }
  return !CODE_GRAPH_TARGETLESS_QUERY_MODES.some(
    (targetless) => targetless === mode,
  );
}

export const CODE_GRAPH_EXPLAIN_MAX_FLOWS = 3;

export interface CodeGraphToolEnvelope {
  status: 'ok' | 'unavailable' | 'error';
  summary: string;
  truncated: boolean;
  suggestedNextTools?: string[];
}

export interface CodeGraphContextResult extends CodeGraphToolEnvelope {
  snapshotState?: CodeGraphSnapshotState;
  buildState?: CodeGraphBuildState;
  readFailure?: CodeGraphReadFailure;
  diagnostics?: CodeGraphDiagnostics | null;
  hasGraph: boolean;
  lastBuildAt: number | null;
  fileCount: number;
  symbolCount: number;
  edgeCount: number;
  unresolvedEdgeCount: number;
  filesWithErrors: number;
  repositories: Array<{ repoId: string; fileCount: number }>;
  communityCount: number;
  flowCount: number;
  derivedAt: number | null;
  derivedState?: 'stale';
  topCommunities: CodeGraphCommunityHit[];
  customLanguages?: { loaded: string[]; warnings: string[] };
}

export interface CodeGraphSymbolHit {
  matchKind?: 'exact' | 'prefix' | 'token-prefix' | 'fragment';
  qualifiedName: string;
  kind: string;
  filePath: string;
  line: number | null;
  label?: string;
}

export interface CodeGraphCommunityHit {
  id: string;
  label: string;
  size: number;
  cohesion: number;
}

export interface CodeGraphFlowHit {
  id: string;
  name: string;
  criticality: number;
  symbolCount: number;
  fileSpread: number;
}

export interface CodeGraphQueryResult extends CodeGraphToolEnvelope {
  mode: CodeGraphQueryMode;
  target: string;
  hits: CodeGraphSymbolHit[];
  path?: CodeGraphPathResult;
  fileSummary?: {
    file: string;
    symbols: Array<{ qualifiedName: string; kind: string; exported: boolean }>;
    imports: string[];
    importerCount: number;
  };
  scripts?: Array<{ name: string; command: string | null }>;
  ipcChannel?: {
    channel: {
      qualifiedName: string;
      filePath: string;
      signature: string | null;
      line: number;
    } | null;
    handlers: CodeGraphSymbolHit[];
    invokers: CodeGraphSymbolHit[];
    ambiguousCount: number;
    unresolvedCallSiteCount: number;
  };
  communities?: CodeGraphCommunityHit[];
  flows?: CodeGraphFlowHit[];
}

export interface CodeGraphSearchResultPayload extends CodeGraphToolEnvelope {
  hits: CodeGraphSymbolHit[];
}

export interface CodeGraphExplainResult extends CodeGraphToolEnvelope {
  symbol?: {
    qualifiedName: string;
    kind: string;
    filePath: string;
    lineStart: number;
    lineEnd: number;
    signature: string | null;
    exported: boolean;
  };
  callers: CodeGraphSymbolHit[];
  callees: CodeGraphSymbolHit[];
  tests: string[];
  community: CodeGraphCommunityHit | null;
  flows: CodeGraphFlowHit[];
}

export interface CodeGraphImpactResult extends CodeGraphToolEnvelope {
  impacted: Array<CodeGraphSymbolHit & { depth: number }>;
  maxDepth: number;
}

export interface CodeGraphBuildToolResult extends CodeGraphToolEnvelope {
  lastBuildAt?: number;
  filesScanned: number;
  filesParsed: number;
  filesUnchanged: number;
  filesRemoved: number;
  filesSkipped: number;
  parseFailures: number;
  durationMs: number;
  customLanguageWarnings?: string[];
  derivedWarnings?: string[];
}

export function collectCodeGraphDerivedBuildWarnings(
  derived: readonly CodeGraphDerivedRepoStats[],
): string[] {
  return derived.flatMap((repoStats) => repoStats.warnings);
}

export const CODE_GRAPH_TOOL_MINIMAL_RESULTS = 5;

export const CODE_GRAPH_FILE_SUMMARY_MAX_SYMBOLS = 100;

export interface CodeGraphPathRequest {
  mode: 'call-path' | 'relationship-path';
  target: string;
  to: string;
  repoId?: string;
  maxDepth?: number;
  maxNodes?: number;
}

export interface CodeGraphPathHop {
  source: string;
  target: string;
  kind: string;
  direction: 'forward' | 'reverse';
  filePath: string;
  line: number | null;
  confidenceTier: string;
  confidenceScore: number;
  resolverId: string | null;
  evidence: string;
  evidenceTruncated: boolean;
}

export interface CodeGraphPathResult {
  status:
    | 'found'
    | 'no-path'
    | 'budget-exhausted'
    | 'endpoint-not-found'
    | 'ambiguous-endpoint';
  hops: CodeGraphPathHop[];
  visitedNodes: number;
  visitedEdges: number;
  limits: { maxDepth: number; maxNodes: number; maxEdges: number };
}

export interface CodeGraphQueryRequest {
  to?: string;
  maxDepth?: number;
  maxNodes?: number;
  mode: CodeGraphQueryMode;
  target?: string;
  repoId?: string;
  detailLevel?: CodeGraphDetailLevel;
  limit?: number;
}

export interface CodeGraphSearchRequest {
  query: string;
  limit?: number;
  detailLevel?: CodeGraphDetailLevel;
}

export interface CodeGraphExplainRequest {
  qualifiedName: string;
  repoId?: string;
}

export interface CodeGraphImpactRequest {
  target: string;
  maxDepth?: number;
  maxNodes?: number;
  detailLevel?: CodeGraphDetailLevel;
}

export type CodeGraphChangeKind = 'modified' | 'added-file' | 'deleted-file';

export interface CodeGraphChangedSymbolPayload {
  qualifiedName: string;
  kind: string;
  filePath: string;
  lineStart: number;
  lineEnd: number;
  changeKind: CodeGraphChangeKind;
}

export type CodeGraphRiskLevel = 'low' | 'medium' | 'high' | 'critical';

export interface CodeGraphRiskAssessment {
  score: number;
  level: CodeGraphRiskLevel;
  reasons: string[];
  formula: string;
  staleInputs?: Array<'flowParticipation' | 'communityCrossing'>;
}

export const CODE_GRAPH_CHANGE_DETAIL_MAX_ITEMS = 200;

export interface DetectChangedSymbolsRequest {
  baseRef?: string;
  repoId?: string;
  detailLevel?: CodeGraphDetailLevel;
}

export interface DetectChangedSymbolsResult extends CodeGraphToolEnvelope {
  baseRef: string;
  lastBuildAt: number | null;
  changed: CodeGraphChangedSymbolPayload[];
  unmatchedFiles: string[];
}

export interface CompareChangeImpactRequest {
  baseRef?: string;
  repoId?: string;
  maxDepth?: number;
  detailLevel?: CodeGraphDetailLevel;
}

export interface CodeGraphChangeDelta {
  addedCount: number;
  removedCount: number;
  signatureChangedCount: number;
  added?: CodeGraphChangedSymbolPayload[];
  removed?: Array<{ qualifiedName: string; kind: string; filePath: string }>;
  signatureChanged?: Array<{
    qualifiedName: string;
    before: string | null;
    after: string | null;
  }>;
}

export interface CompareChangeImpactResult extends CodeGraphToolEnvelope {
  baseRef: string;
  lastBuildAt: number | null;
  delta: CodeGraphChangeDelta;
  impacted: Array<CodeGraphSymbolHit & { depth: number }>;
  impactedTests: string[];
  risk: CodeGraphRiskAssessment;
}

export interface GetReviewContextRequest {
  baseRef?: string;
  repoId?: string;
  detailLevel?: CodeGraphDetailLevel;
}

export interface CodeGraphChangedSymbolReview {
  qualifiedName: string;
  kind: string;
  filePath: string;
  changeKind: CodeGraphChangeKind;
  riskScore: number;
  riskReasons: string[];
}

export interface CodeGraphTestGap {
  qualifiedName: string;
  kind: string;
  filePath: string;
}

export interface CodeGraphReviewPriority {
  qualifiedName: string;
  score: number;
}

export interface GetReviewContextResult extends CodeGraphToolEnvelope {
  baseRef: string;
  lastBuildAt: number | null;
  changedSymbols: CodeGraphChangedSymbolReview[];
  impactedFiles: string[];
  impactedTests: string[];
  testGaps: CodeGraphTestGap[];
  reviewPriorities: CodeGraphReviewPriority[];
  risk: CodeGraphRiskAssessment;
}

export const CODE_GRAPH_SNAPSHOT_SCHEMA_VERSION = 1;

export interface CodeGraphSnapshotGrammar {
  package: string;
  version: string;
  grammar?: string;
  built?: boolean;
}

export interface CodeGraphSnapshotFile {
  relativePath: string;
  language: string | null;
  contentHash: string | null;
  sizeBytes: number;
  mtimeNs: string;
  lineCount: number | null;
  grammarId: string | null;
  grammarAbi: number | null;
  parseStatus: CodeGraphParseStatus;
  hasErrors: boolean;
}

export interface CodeGraphSnapshotSymbol {
  qualifiedName: string;
  kind: CodeGraphSymbolKind;
  signature: string | null;
  filePath: string;
}

export interface CodeGraphSnapshotEdge {
  kind: CodeGraphEdgeKind;
  sourceFilePath: string;
  sourceQualifiedName: string | null;
  targetQualifiedName: string | null;
  targetRef: string | null;
  line: number | null;
  confidenceTier: CodeGraphConfidenceTier;
  confidenceScore: number;
  resolverId: string | null;
  evidence: Record<string, unknown>;
}

export interface CodeGraphSnapshotEnvelope {
  schemaVersion: number;
  generatedAt: string;
  repository: {
    repoId: string;
    gitHead: string | null;
  };
  grammars: CodeGraphSnapshotGrammar[];
  files: CodeGraphSnapshotFile[];
  symbols: CodeGraphSnapshotSymbol[];
  edges: CodeGraphSnapshotEdge[];
}
