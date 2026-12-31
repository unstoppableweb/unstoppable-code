import type { ChangeImpactHit } from '../impact/change-impact';
import type { ChangedSymbol } from '../impact/changed-symbols';
import { isSafeGitRef } from '../git/diff';
import type { CodeGraphSymbolDegreeSummary } from '../store/graph-store';
import type {
  CodeGraphCommunityRecord,
  CodeGraphCustomLanguagesReport,
  CodeGraphFlowRecord,
  CodeGraphRepositoryInput,
} from '../types/code-graph';
import {
  CODE_GRAPH_CHANGE_DETAIL_MAX_ITEMS,
  CODE_GRAPH_DERIVED_NONE_NOTE,
  CODE_GRAPH_DERIVED_STALE_NOTE,
  CODE_GRAPH_EXPLAIN_MAX_FLOWS,
  CODE_GRAPH_FILE_SUMMARY_MAX_SYMBOLS,
  CODE_GRAPH_IMPACT_DEFAULT_DEPTH,
  CODE_GRAPH_IMPACT_DEFAULT_NODES,
  CODE_GRAPH_IMPACT_MAX_DEPTH,
  CODE_GRAPH_IMPACT_MAX_NODES,
  CODE_GRAPH_TOOL_DEFAULT_RESULTS,
  CODE_GRAPH_TOOL_MAX_RESULTS,
  CODE_GRAPH_TOOL_MINIMAL_RESULTS,
  codeGraphDerivedState,
  codeGraphQueryModeRequiresTarget,
  type CodeGraphBuildState,
  type CodeGraphBuildToolResult,
  type CodeGraphChangeDelta,
  type CodeGraphChangedSymbolPayload,
  type CodeGraphCommunityHit,
  type CodeGraphContextResult,
  type CodeGraphDetailLevel,
  type CodeGraphExplainRequest,
  type CodeGraphExplainResult,
  type CodeGraphFlowHit,
  type CodeGraphImpactRequest,
  type CodeGraphImpactResult,
  type CodeGraphPathResult,
  type CodeGraphQueryMode,
  type CodeGraphQueryRequest,
  type CodeGraphQueryResult,
  type CodeGraphRiskAssessment,
  type CodeGraphSearchRequest,
  type CodeGraphSearchResultPayload,
  type CodeGraphSymbolHit,
  type CompareChangeImpactRequest,
  type CompareChangeImpactResult,
  type DetectChangedSymbolsRequest,
  type DetectChangedSymbolsResult,
  type GetReviewContextRequest,
  type GetReviewContextResult,
} from '../types/code-graph-tools';
import {
  buildOrUpdateCodeGraphSchema,
  compareChangeImpactSchema,
  detectChangedSymbolsSchema,
  explainCodeSymbolSchema,
  getCodeGraphContextSchema,
  getImpactRadiusSchema,
  getReviewContextSchema,
  queryCodeGraphSchema,
  searchCodeGraphSchema,
} from './agent-tool-schemas';
import {
  CodeGraphReadFailureError,
  codeGraphReadFailure,
  CodeGraphWorkerReadError,
} from './read-failure';
import type {
  CodeGraphReadCall,
  CodeGraphWorkerReadResult,
} from './read-protocol';
import type { CodeGraphServiceRead } from './read-service';

const CODE_GRAPH_UNAVAILABLE_MESSAGE =
  'Code graph tools are not available for this project.';

type CodeGraphAgentReadKind =
  | 'context'
  | 'query'
  | 'search'
  | 'explain'
  | 'impact-radius'
  | 'detect-changed'
  | 'compare-impact'
  | 'review-context';

interface CodeGraphAgentBuild {
  readonly filesScanned: number;
  readonly filesParsed: number;
  readonly filesUnchanged: number;
  readonly filesRemoved: number;
  readonly filesSkipped: number;
  readonly parseFailures: number;
  readonly durationMs: number;
  readonly lastBuildAt: string | null;
  readonly derivedPending: boolean;
  readonly customLanguageDiagnostics:
    | readonly { readonly entryId: string | null; readonly message: string }[]
    | null;
  readonly derivedWarnings: string[] | null;
}

interface CodeGraphAgentBuildRefusal {
  readonly code: string;
  readonly failure?: string;
  readonly message: string;
}

export interface CodeGraphAgentToolHost {
  rejection(toolName: string): string | null;
  available(): boolean;
  present(): Promise<boolean>;
  buildState(): CodeGraphBuildState;
  read(
    kind: CodeGraphAgentReadKind,
    read: CodeGraphServiceRead,
  ): Promise<CodeGraphWorkerReadResult>;
  build(): Promise<CodeGraphAgentBuild>;
  buildRefusalOf(error: unknown): CodeGraphAgentBuildRefusal | null;
  readonly buildWaitTimeoutMs: number;
  repairSummary(): void;
  repositories(): Promise<CodeGraphRepositoryInput[]>;
  mergeBase(rootPath: string, ref: string): Promise<string | null>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const NO_GRAPH_MESSAGE =
  'No code graph yet for this worktree — call BuildOrUpdateCodeGraph first.';
const NO_GRAPH_SUGGESTIONS = ['BuildOrUpdateCodeGraph'];

class AgentBuildWaitTimeoutError extends Error {
  public constructor() {
    super(
      'Timed out after 10 minutes waiting for the code graph build. The build is still queued or running in the background; wait and try GetCodeGraphContext or BuildOrUpdateCodeGraph again later.',
    );
    this.name = 'AgentBuildWaitTimeoutError';
  }
}

async function waitForAgentBuild<T>(
  build: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new AgentBuildWaitTimeoutError()),
      timeoutMs,
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([build, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(Math.floor(value), max));
}

function errorMessage(error: unknown): string {
  if (
    error instanceof CodeGraphReadFailureError ||
    error instanceof CodeGraphWorkerReadError
  )
    return 'The retained Code Graph could not be read. Try again.';
  return error instanceof Error ? error.message : String(error);
}

function resolveTargetRepository(
  repositories: readonly CodeGraphRepositoryInput[],
  repoId: string | undefined,
): { repository: CodeGraphRepositoryInput } | { error: string } {
  if (repositories.length === 0) {
    return { error: 'No repositories found for this worktree.' };
  }
  if (repoId === undefined) {
    return { repository: repositories[0] };
  }
  const match = repositories.find((repository) => repository.repoId === repoId);
  if (match === undefined) {
    const known = repositories
      .map((repository) => repository.repoId)
      .join(', ');
    return {
      error: `Unknown repoId "${repoId}" for this worktree. Known repositories: ${known}.`,
    };
  }
  return { repository: match };
}

function repoNameSuffix(
  repositories: readonly CodeGraphRepositoryInput[],
  repoId: string,
): string {
  return repositories.length > 1 ? ` (repo: ${repoId})` : '';
}

const DEFAULT_BASE_REF_CANDIDATES: readonly string[] = [
  'origin/develop',
  'develop',
  'origin/main',
  'main',
];

async function resolveBaseRef(
  runtime: CodeGraphAgentToolHost,
  rootPath: string,
  requestedBaseRef: string | undefined,
): Promise<{ baseRef: string } | { error: string }> {
  if (requestedBaseRef !== undefined) {
    if (!isSafeGitRef(requestedBaseRef)) {
      return { error: `Unsafe git ref: "${requestedBaseRef}".` };
    }
    return { baseRef: requestedBaseRef };
  }
  for (const candidate of DEFAULT_BASE_REF_CANDIDATES) {
    const mergeBase = await runtime.mergeBase(rootPath, candidate);
    if (mergeBase !== null) {
      return { baseRef: mergeBase };
    }
  }
  return { baseRef: 'HEAD' };
}

async function hasCodeGraph(runtime: CodeGraphAgentToolHost): Promise<boolean> {
  try {
    return await runtime.present();
  } catch {
    return true;
  }
}

async function runReadTask(
  runtime: CodeGraphAgentToolHost,
  kind: CodeGraphAgentReadKind,
  read: CodeGraphServiceRead,
): Promise<CodeGraphWorkerReadResult> {
  return runtime.read(kind, read);
}

async function runReadCalls(
  runtime: CodeGraphAgentToolHost,
  kind: 'context' | 'query' | 'search' | 'explain' | 'impact-radius',
  calls: readonly CodeGraphReadCall[],
): Promise<unknown[]> {
  const result = await runReadTask(runtime, kind, { kind: 'calls', calls });
  if (result.kind !== 'calls') {
    throw new Error('Code graph read worker returned an unexpected result');
  }
  return result.value;
}

function toCustomLanguagesStatus(
  report: Pick<CodeGraphCustomLanguagesReport, 'loaded' | 'diagnostics'> | null,
): { loaded: string[]; warnings: string[] } | undefined {
  if (report === null) {
    return undefined;
  }
  return {
    loaded: report.loaded.map((language) => language.id),
    warnings: report.diagnostics.map((diagnostic) =>
      diagnostic.entryId === null
        ? diagnostic.message
        : `${diagnostic.entryId}: ${diagnostic.message}`,
    ),
  };
}

function toChangedSymbolPayload(
  symbol: ChangedSymbol,
): CodeGraphChangedSymbolPayload {
  return {
    qualifiedName: symbol.qualifiedName,
    kind: symbol.kind,
    filePath: symbol.filePath,
    lineStart: symbol.lineStart,
    lineEnd: symbol.lineEnd,
    changeKind: symbol.changeKind,
  };
}

function toImpactHitPayload(
  hit: ChangeImpactHit,
): CodeGraphSymbolHit & { depth: number } {
  return {
    qualifiedName: hit.qualifiedName,
    kind: hit.kind,
    filePath: hit.filePath,
    line: null,
    depth: hit.depth,
  };
}

function capList<T>(
  items: readonly T[],
  detailLevel: CodeGraphDetailLevel,
  standardCap: number,
): { items: T[]; truncated: boolean } {
  const cap =
    detailLevel === 'standard' ? standardCap : CODE_GRAPH_TOOL_MINIMAL_RESULTS;
  const capped = items.slice(0, cap);
  return { items: capped, truncated: items.length > capped.length };
}

function capForMinimal<T>(
  items: readonly T[],
  detailLevel: CodeGraphDetailLevel,
): { items: T[]; truncated: boolean } {
  return capList(items, detailLevel, items.length);
}

const EMPTY_RISK: CodeGraphRiskAssessment = {
  score: 0,
  level: 'low',
  reasons: [],
  formula: '',
};

function unavailableDetect(
  message: string,
  suggestedNextTools?: string[],
): DetectChangedSymbolsResult {
  return {
    status: 'unavailable',
    summary: message,
    truncated: false,
    ...(suggestedNextTools ? { suggestedNextTools } : {}),
    baseRef: '',
    lastBuildAt: null,
    changed: [],
    unmatchedFiles: [],
  };
}

function errorDetect(message: string): DetectChangedSymbolsResult {
  return {
    status: 'error',
    summary: message,
    truncated: false,
    baseRef: '',
    lastBuildAt: null,
    changed: [],
    unmatchedFiles: [],
  };
}

function unavailableCompare(
  message: string,
  suggestedNextTools?: string[],
): CompareChangeImpactResult {
  return {
    status: 'unavailable',
    summary: message,
    truncated: false,
    ...(suggestedNextTools ? { suggestedNextTools } : {}),
    baseRef: '',
    lastBuildAt: null,
    delta: { addedCount: 0, removedCount: 0, signatureChangedCount: 0 },
    impacted: [],
    impactedTests: [],
    risk: EMPTY_RISK,
  };
}

function errorCompare(message: string): CompareChangeImpactResult {
  return {
    status: 'error',
    summary: message,
    truncated: false,
    baseRef: '',
    lastBuildAt: null,
    delta: { addedCount: 0, removedCount: 0, signatureChangedCount: 0 },
    impacted: [],
    impactedTests: [],
    risk: EMPTY_RISK,
  };
}

function unavailableReview(
  message: string,
  suggestedNextTools?: string[],
): GetReviewContextResult {
  return {
    status: 'unavailable',
    summary: message,
    truncated: false,
    ...(suggestedNextTools ? { suggestedNextTools } : {}),
    baseRef: '',
    lastBuildAt: null,
    changedSymbols: [],
    impactedFiles: [],
    impactedTests: [],
    testGaps: [],
    reviewPriorities: [],
    risk: EMPTY_RISK,
  };
}

function errorReview(message: string): GetReviewContextResult {
  return {
    status: 'error',
    summary: message,
    truncated: false,
    baseRef: '',
    lastBuildAt: null,
    changedSymbols: [],
    impactedFiles: [],
    impactedTests: [],
    testGaps: [],
    reviewPriorities: [],
    risk: EMPTY_RISK,
  };
}

function resolveDetailLimit(
  detailLevel: CodeGraphDetailLevel,
  requestedLimit: number | undefined,
): number {
  if (detailLevel === 'standard') {
    return clamp(
      requestedLimit ?? CODE_GRAPH_TOOL_DEFAULT_RESULTS,
      1,
      CODE_GRAPH_TOOL_MAX_RESULTS,
    );
  }
  return CODE_GRAPH_TOOL_MINIMAL_RESULTS;
}

function formatUnresolvedIpcCallSiteNote(
  unresolvedCallSiteCount: number,
): string {
  if (unresolvedCallSiteCount === 0) {
    return '';
  }
  return ` ${unresolvedCallSiteCount} call site(s) remain unbound due to an ambiguous duplicate declaration.`;
}

function formatAmbiguousIpcChannelSummary(
  target: string,
  ambiguousCount: number,
  ambiguousLookup: 'key' | 'signature-value' | undefined,
): string {
  const matched =
    ambiguousLookup === 'signature-value'
      ? { noun: 'value', clause: 'declare this string value' }
      : { noun: 'key', clause: 'declare this key' };
  return `Ambiguous channel ${matched.noun} "${target}": ${ambiguousCount} channel(s) ${matched.clause}; retry with a qualified name (path/to/file.ts::ipc.<key>) and repoId to disambiguate.`;
}

function fileHit(filePath: string): CodeGraphSymbolHit {
  return { qualifiedName: filePath, kind: 'file', filePath, line: null };
}

function isNumberOrNull(value: unknown): value is number | null {
  return value === null || typeof value === 'number';
}

function isArrayOf<T>(
  value: unknown,
  guard: (entry: unknown) => entry is T,
): value is T[] {
  return Array.isArray(value) && value.every(guard);
}

function expectWorkerValue<T>(
  value: unknown,
  guard: (entry: unknown) => entry is T,
  description: string,
): T {
  if (!guard(value)) {
    throw new Error(`Code graph read worker returned invalid ${description}`);
  }
  return value;
}

function isStringArray(value: unknown): value is string[] {
  return isArrayOf(
    value,
    (entry): entry is string => typeof entry === 'string',
  );
}

function isCodeGraphSymbolHit(value: unknown): value is CodeGraphSymbolHit {
  return (
    isRecord(value) &&
    typeof value.qualifiedName === 'string' &&
    typeof value.kind === 'string' &&
    typeof value.filePath === 'string' &&
    isNumberOrNull(value.line)
  );
}

function isCommunityRecord(value: unknown): value is CodeGraphCommunityRecord {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.label === 'string' &&
    typeof value.size === 'number' &&
    typeof value.cohesion === 'number'
  );
}

function isFlowRecord(value: unknown): value is CodeGraphFlowRecord {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.criticality === 'number' &&
    typeof value.symbolCount === 'number' &&
    typeof value.fileSpread === 'number'
  );
}

type FileSummaryResult = NonNullable<CodeGraphQueryResult['fileSummary']>;

function isFileSummaryResult(value: unknown): value is FileSummaryResult {
  return (
    isRecord(value) &&
    typeof value.file === 'string' &&
    isArrayOf(
      value.symbols,
      (entry): entry is FileSummaryResult['symbols'][number] =>
        isRecord(entry) &&
        typeof entry.qualifiedName === 'string' &&
        typeof entry.kind === 'string' &&
        typeof entry.exported === 'boolean',
    ) &&
    isStringArray(value.imports) &&
    typeof value.importerCount === 'number'
  );
}

type ScriptResult = NonNullable<CodeGraphQueryResult['scripts']>[number];

function isScriptResult(value: unknown): value is ScriptResult {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    (value.command === null || typeof value.command === 'string')
  );
}

type IpcChannelResult = NonNullable<CodeGraphQueryResult['ipcChannel']> & {
  ambiguousLookup?: 'key' | 'signature-value';
};

function isIpcChannelResult(value: unknown): value is IpcChannelResult {
  const channelValid =
    isRecord(value) &&
    (value.channel === null ||
      (isRecord(value.channel) &&
        typeof value.channel.qualifiedName === 'string' &&
        typeof value.channel.filePath === 'string' &&
        (value.channel.signature === null ||
          typeof value.channel.signature === 'string') &&
        typeof value.channel.line === 'number'));
  return (
    channelValid &&
    isArrayOf(value.handlers, isCodeGraphSymbolHit) &&
    isArrayOf(value.invokers, isCodeGraphSymbolHit) &&
    typeof value.ambiguousCount === 'number' &&
    typeof value.unresolvedCallSiteCount === 'number' &&
    (value.ambiguousLookup === undefined ||
      value.ambiguousLookup === 'key' ||
      value.ambiguousLookup === 'signature-value')
  );
}

function isDerivedStats(
  value: unknown,
): value is { communityCount: number; flowCount: number; stale?: true } {
  return (
    isRecord(value) &&
    typeof value.communityCount === 'number' &&
    typeof value.flowCount === 'number' &&
    (value.stale === undefined || value.stale === true)
  );
}

function derivedResultNote(stats: { stale?: true }, count: number): string {
  if (stats.stale === true) return ` (${CODE_GRAPH_DERIVED_STALE_NOTE})`;
  return count === 0 ? ` (${CODE_GRAPH_DERIVED_NONE_NOTE})` : '';
}

function staleRiskInputsNote(risk: {
  staleInputs?: readonly string[];
}): string {
  return risk.staleInputs !== undefined && risk.staleInputs.length > 0
    ? ' (flow/community inputs stale)'
    : '';
}

function isSymbolDegreeSummary(
  value: unknown,
): value is CodeGraphSymbolDegreeSummary {
  return (
    isRecord(value) &&
    typeof value.qualifiedName === 'string' &&
    typeof value.kind === 'string' &&
    typeof value.filePath === 'string' &&
    typeof value.degree === 'number'
  );
}

function isSearchResult(value: unknown): value is {
  qualifiedName: string;
  kind: string;
  filePath: string;
  lineStart: number;
} {
  return (
    isRecord(value) &&
    typeof value.qualifiedName === 'string' &&
    typeof value.kind === 'string' &&
    typeof value.filePath === 'string' &&
    typeof value.lineStart === 'number'
  );
}

type ExplainSymbol = NonNullable<CodeGraphExplainResult['symbol']>;

function isExplainSymbol(value: unknown): value is ExplainSymbol {
  return (
    isRecord(value) &&
    typeof value.qualifiedName === 'string' &&
    typeof value.kind === 'string' &&
    typeof value.filePath === 'string' &&
    typeof value.lineStart === 'number' &&
    typeof value.lineEnd === 'number' &&
    (value.signature === null || typeof value.signature === 'string') &&
    typeof value.exported === 'boolean'
  );
}

function isImpactEntry(value: unknown): value is {
  qualifiedName: string;
  kind: string;
  filePath: string;
  depth: number;
} {
  return (
    isRecord(value) &&
    typeof value.qualifiedName === 'string' &&
    typeof value.kind === 'string' &&
    typeof value.filePath === 'string' &&
    typeof value.depth === 'number'
  );
}

function isDocHitEntry(value: unknown): value is Parameters<typeof docHit>[0] {
  return (
    isRecord(value) &&
    typeof value.qualifiedName === 'string' &&
    typeof value.filePath === 'string' &&
    isNumberOrNull(value.line)
  );
}

function isRationaleHitEntry(
  value: unknown,
): value is Parameters<typeof rationaleHit>[0] {
  return (
    isRecord(value) &&
    typeof value.qualifiedName === 'string' &&
    typeof value.marker === 'string' &&
    (value.text === null || typeof value.text === 'string') &&
    typeof value.filePath === 'string' &&
    isNumberOrNull(value.line)
  );
}

function docHit(entry: {
  qualifiedName: string;
  filePath: string;
  line: number | null;
}): CodeGraphSymbolHit {
  return {
    qualifiedName: entry.qualifiedName,
    kind: 'doc_section',
    filePath: entry.filePath,
    line: entry.line,
  };
}

function rationaleHit(entry: {
  qualifiedName: string;
  marker: string;
  text: string | null;
  filePath: string;
  line: number | null;
}): CodeGraphSymbolHit {
  return {
    qualifiedName: entry.qualifiedName,
    kind: 'rationale',
    filePath: entry.filePath,
    line: entry.line,
    label:
      entry.text === null ? entry.marker : `${entry.marker}: ${entry.text}`,
  };
}

function communityHit(record: CodeGraphCommunityRecord): CodeGraphCommunityHit {
  return {
    id: record.id,
    label: record.label,
    size: record.size,
    cohesion: record.cohesion,
  };
}

function flowHit(record: CodeGraphFlowRecord): CodeGraphFlowHit {
  return {
    id: record.id,
    name: record.name,
    criticality: record.criticality,
    symbolCount: record.symbolCount,
    fileSpread: record.fileSpread,
  };
}

function hubHit(entry: CodeGraphSymbolDegreeSummary): CodeGraphSymbolHit {
  return {
    qualifiedName: entry.qualifiedName,
    kind: entry.kind,
    filePath: entry.filePath,
    line: null,
    label: `degree ${entry.degree}`,
  };
}

const CODE_GRAPH_DERIVED_QUERY_FETCH_CAP = 1000;

function readCallForMode(
  mode: Exclude<
    CodeGraphQueryMode,
    | 'call-path'
    | 'relationship-path'
    | 'file-summary'
    | 'scripts-for-file'
    | 'ipc-channel'
    | 'communities'
    | 'flows'
    | 'hubs'
  >,
  target: string,
  repoId: string | undefined,
): CodeGraphReadCall {
  switch (mode) {
    case 'callers':
    case 'callees':
    case 'imports':
    case 'children':
      return { method: mode, target, ...(repoId ? { repoId } : {}) };
    case 'importers':
    case 'tests-for':
    case 'docs-for':
    case 'rationale-for':
      return { method: mode, target, ...(repoId ? { repoId } : {}) };
  }
}

function hitsForMode(
  mode: Exclude<
    CodeGraphQueryMode,
    | 'call-path'
    | 'relationship-path'
    | 'file-summary'
    | 'scripts-for-file'
    | 'ipc-channel'
    | 'communities'
    | 'flows'
    | 'hubs'
  >,
  raw: unknown,
): CodeGraphSymbolHit[] {
  if (mode === 'importers' || mode === 'tests-for') {
    return expectWorkerValue(raw, isStringArray, `${mode} results`).map(
      fileHit,
    );
  }
  if (mode === 'docs-for') {
    return expectWorkerValue(
      raw,
      (value): value is Parameters<typeof docHit>[0][] =>
        isArrayOf(value, isDocHitEntry),
      'docs results',
    ).map(docHit);
  }
  if (mode === 'rationale-for') {
    return expectWorkerValue(
      raw,
      (value): value is Parameters<typeof rationaleHit>[0][] =>
        isArrayOf(value, isRationaleHitEntry),
      'rationale results',
    ).map(rationaleHit);
  }
  return expectWorkerValue(
    raw,
    (value): value is CodeGraphSymbolHit[] =>
      isArrayOf(value, isCodeGraphSymbolHit),
    `${mode} results`,
  );
}

function unavailableContext(
  message: string,
  suggestedNextTools?: string[],
): CodeGraphContextResult {
  return {
    status: 'unavailable',
    snapshotState: 'missing',
    buildState: 'idle',
    summary: `${message} Counts are unmeasured.`,
    truncated: false,
    ...(suggestedNextTools ? { suggestedNextTools } : {}),
    hasGraph: false,
    lastBuildAt: null,
    fileCount: 0,
    symbolCount: 0,
    edgeCount: 0,
    unresolvedEdgeCount: 0,
    filesWithErrors: 0,
    repositories: [],
    communityCount: 0,
    flowCount: 0,
    derivedAt: null,
    topCommunities: [],
  };
}

function pendingContext(
  runtime: CodeGraphAgentToolHost,
  hasGraph: boolean,
  lastBuildAt: number | null = null,
): CodeGraphContextResult {
  const buildState = runtime.buildState();
  return {
    ...unavailableContext(
      'The retained Code Graph summary is not ready. Try again.',
    ),
    status: 'ok',
    snapshotState: 'summary-pending',
    buildState,
    hasGraph,
    lastBuildAt,
    suggestedNextTools: ['GetCodeGraphContext', 'BuildOrUpdateCodeGraph'],
  };
}

function unavailableBuild(message: string): CodeGraphBuildToolResult {
  return {
    status: 'unavailable',
    summary: message,
    truncated: false,
    filesScanned: 0,
    filesParsed: 0,
    filesUnchanged: 0,
    filesRemoved: 0,
    filesSkipped: 0,
    parseFailures: 0,
    durationMs: 0,
  };
}

function errorBuild(message: string): CodeGraphBuildToolResult {
  return {
    status: 'error',
    summary: message,
    truncated: false,
    filesScanned: 0,
    filesParsed: 0,
    filesUnchanged: 0,
    filesRemoved: 0,
    filesSkipped: 0,
    parseFailures: 0,
    durationMs: 0,
  };
}

function unavailableQuery(
  mode: CodeGraphQueryMode,
  target: string,
  message: string,
  suggestedNextTools?: string[],
): CodeGraphQueryResult {
  return {
    status: 'unavailable',
    summary: message,
    truncated: false,
    ...(suggestedNextTools ? { suggestedNextTools } : {}),
    mode,
    target,
    hits: [],
  };
}

function unavailableSearch(
  message: string,
  suggestedNextTools?: string[],
): CodeGraphSearchResultPayload {
  return {
    status: 'unavailable',
    summary: message,
    truncated: false,
    ...(suggestedNextTools ? { suggestedNextTools } : {}),
    hits: [],
  };
}

function unavailableExplain(
  message: string,
  suggestedNextTools?: string[],
): CodeGraphExplainResult {
  return {
    status: 'unavailable',
    summary: message,
    truncated: false,
    ...(suggestedNextTools ? { suggestedNextTools } : {}),
    callers: [],
    callees: [],
    tests: [],
    community: null,
    flows: [],
  };
}

function unavailableImpact(
  message: string,
  suggestedNextTools?: string[],
): CodeGraphImpactResult {
  return {
    status: 'unavailable',
    summary: message,
    truncated: false,
    ...(suggestedNextTools ? { suggestedNextTools } : {}),
    impacted: [],
    maxDepth: 0,
  };
}

async function getCodeGraphContext(
  runtime: CodeGraphAgentToolHost,
): Promise<CodeGraphContextResult> {
  const rejection = runtime.rejection('GetCodeGraphContext');
  if (rejection !== null) return unavailableContext(rejection);
  const buildState = (): CodeGraphBuildState => runtime.buildState();
  if (!(await hasCodeGraph(runtime))) {
    return {
      ...unavailableContext(NO_GRAPH_MESSAGE, NO_GRAPH_SUGGESTIONS),
      buildState: buildState(),
    };
  }
  try {
    const result = await runReadTask(runtime, 'context', {
      kind: 'summary',
    });
    if (result.kind !== 'readonly-summary')
      throw new CodeGraphReadFailureError('invalid-response');
    const read = result.value;
    if (read.state === 'error')
      throw new CodeGraphReadFailureError(
        read.classification === 'busy' ? 'busy' : 'database-error',
      );
    if (read.state === 'missing')
      return {
        ...unavailableContext(NO_GRAPH_MESSAGE, NO_GRAPH_SUGGESTIONS),
        buildState: buildState(),
      };
    if (read.state === 'pending' && read.reason === 'build-incomplete') {
      const pending = pendingContext(
        runtime,
        await hasCodeGraph(runtime),
        read.observed.lastBuildAt,
      );
      return pending.buildState === 'idle'
        ? {
            ...pending,
            summary:
              'The Code Graph has no completed build. Run BuildOrUpdateCodeGraph. Counts are unmeasured.',
            suggestedNextTools: ['BuildOrUpdateCodeGraph'],
            diagnostics: read.diagnostics,
          }
        : { ...pending, diagnostics: read.diagnostics };
    }
    if (read.state === 'pending') {
      runtime.repairSummary();
      return {
        ...pendingContext(
          runtime,
          await hasCodeGraph(runtime),
          read.observed.lastBuildAt,
        ),
        diagnostics: read.diagnostics,
      };
    }
    const projection = read.projection;
    const counts = projection.totals;
    const customLanguages = toCustomLanguagesStatus(projection.customLanguages);
    const derivedStale =
      codeGraphDerivedState({
        lastBuildAt: projection.lastBuildAt,
        derivedAt: projection.derivedAt,
        communityCount: counts.communityCount,
        flowCount: counts.flowCount,
      }) === 'stale';
    return {
      status: 'ok',
      snapshotState: 'readable',
      buildState: buildState(),
      summary: `Code graph: ${counts.fileCount} file(s), ${counts.symbolCount} symbol(s), ${counts.edgeCount} edge(s)${counts.contextUnresolvedEdgeCount > 0 ? `, ${counts.contextUnresolvedEdgeCount} unresolved` : ''}${derivedStale ? ` (${CODE_GRAPH_DERIVED_STALE_NOTE})` : ''}.`,
      truncated: false,
      suggestedNextTools: ['QueryCodeGraph', 'SearchCodeGraph'],
      hasGraph: true,
      lastBuildAt: projection.lastBuildAt,
      ...(customLanguages === undefined ? {} : { customLanguages }),
      fileCount: counts.fileCount,
      symbolCount: counts.symbolCount,
      edgeCount: counts.edgeCount,
      unresolvedEdgeCount: counts.contextUnresolvedEdgeCount,
      filesWithErrors: counts.contextFilesWithErrors,
      repositories: projection.repositories.map((repo) => ({
        repoId: repo.repoId,
        fileCount: repo.counts.fileCount,
      })),
      communityCount: counts.communityCount,
      flowCount: counts.flowCount,
      derivedAt: projection.derivedAt,
      ...(derivedStale ? { derivedState: 'stale' as const } : {}),
      diagnostics: read.diagnostics,
      topCommunities: projection.topCommunities.map(
        ({ id, label, size, cohesion }) => ({ id, label, size, cohesion }),
      ),
    };
  } catch (error) {
    return {
      ...unavailableContext(
        'The retained Code Graph could not be read. Try again.',
      ),
      status: 'error',
      snapshotState: 'read-error',
      buildState: buildState(),
      readFailure: codeGraphReadFailure(error),
      hasGraph: await hasCodeGraph(runtime),
    };
  }
}

async function buildOrUpdateCodeGraph(
  runtime: CodeGraphAgentToolHost,
): Promise<CodeGraphBuildToolResult> {
  if (!runtime.available()) {
    return unavailableBuild(CODE_GRAPH_UNAVAILABLE_MESSAGE);
  }
  const rejection = runtime.rejection('BuildOrUpdateCodeGraph');
  if (rejection !== null) {
    return unavailableBuild(rejection);
  }

  try {
    const result = await waitForAgentBuild(
      runtime.build(),
      runtime.buildWaitTimeoutMs,
    );
    const buildResult: CodeGraphBuildToolResult = {
      status: 'ok',
      summary: `Built code graph: ${result.filesParsed} parsed, ${result.filesUnchanged} unchanged, ${result.filesRemoved} removed${result.parseFailures > 0 ? `, ${result.parseFailures} parse failure(s)` : ''} in ${result.durationMs}ms.${result.derivedPending ? ' Derived analysis (communities, flows) is still running; until it completes, those results are reported as stale.' : ''}`,
      truncated: false,
      suggestedNextTools: ['GetCodeGraphContext', 'QueryCodeGraph'],
      filesScanned: result.filesScanned,
      filesParsed: result.filesParsed,
      filesUnchanged: result.filesUnchanged,
      filesRemoved: result.filesRemoved,
      filesSkipped: result.filesSkipped,
      parseFailures: result.parseFailures,
      durationMs: result.durationMs,
    };
    if (result.lastBuildAt !== null) {
      buildResult.lastBuildAt = Date.parse(result.lastBuildAt);
    }
    if (result.customLanguageDiagnostics !== null) {
      buildResult.customLanguageWarnings = result.customLanguageDiagnostics.map(
        (diagnostic) =>
          diagnostic.entryId === null
            ? diagnostic.message
            : `${diagnostic.entryId}: ${diagnostic.message}`,
      );
    }
    if (result.derivedWarnings !== null) {
      buildResult.derivedWarnings = result.derivedWarnings;
    }
    return buildResult;
  } catch (error) {
    if (error instanceof AgentBuildWaitTimeoutError) {
      return errorBuild(error.message);
    }
    const refusal = runtime.buildRefusalOf(error);
    if (refusal === null) {
      return errorBuild(`Failed to build code graph: ${errorMessage(error)}`);
    }
    if (refusal.code === 'worker.codeGraph.unavailable') {
      return unavailableBuild(CODE_GRAPH_UNAVAILABLE_MESSAGE);
    }
    const cause = buildRefusalCause(refusal);
    return errorBuild(
      cause === null
        ? `Failed to build code graph: ${refusal.message}`
        : `Failed to build code graph (${cause}): ${refusal.message}`,
    );
  }
}

const BUILD_FAILURE_CAUSES: Readonly<Record<string, string>> = {
  worker_exit: 'worker-exit',
  spawn_failed: 'spawn-failed',
  post_failed: 'post-failed',
  malformed_response: 'malformed-response',
};

function buildRefusalCause(refusal: CodeGraphAgentBuildRefusal): string | null {
  if (refusal.code === 'worker.codeGraph.buildTimedOut') return 'timeout';
  if (refusal.code === 'worker.codeGraph.buildCanceled') return 'canceled';
  if (refusal.failure === undefined) return null;
  return BUILD_FAILURE_CAUSES[refusal.failure] ?? null;
}

function isPathResult(value: unknown): value is CodeGraphPathResult {
  return (
    isRecord(value) &&
    [
      'found',
      'no-path',
      'budget-exhausted',
      'endpoint-not-found',
      'ambiguous-endpoint',
    ].includes(String(value.status)) &&
    typeof value.visitedNodes === 'number' &&
    typeof value.visitedEdges === 'number' &&
    isRecord(value.limits) &&
    typeof value.limits.maxDepth === 'number' &&
    typeof value.limits.maxNodes === 'number' &&
    typeof value.limits.maxEdges === 'number' &&
    Array.isArray(value.hops) &&
    value.hops.every(
      (hop) =>
        isRecord(hop) &&
        typeof hop.source === 'string' &&
        typeof hop.target === 'string' &&
        typeof hop.kind === 'string' &&
        (hop.direction === 'forward' || hop.direction === 'reverse') &&
        typeof hop.filePath === 'string' &&
        (hop.line === null || typeof hop.line === 'number') &&
        typeof hop.confidenceTier === 'string' &&
        typeof hop.confidenceScore === 'number' &&
        (hop.resolverId === null || typeof hop.resolverId === 'string') &&
        typeof hop.evidence === 'string' &&
        typeof hop.evidenceTruncated === 'boolean',
    )
  );
}

async function queryCodeGraph(
  runtime: CodeGraphAgentToolHost,
  request: CodeGraphQueryRequest,
): Promise<CodeGraphQueryResult> {
  const target = request.target ?? '';

  const rejection = runtime.rejection('QueryCodeGraph');
  if (rejection !== null) {
    return unavailableQuery(request.mode, target, rejection);
  }

  if (target === '' && codeGraphQueryModeRequiresTarget(request.mode)) {
    return {
      status: 'error',
      summary: `QueryCodeGraph mode "${request.mode}" requires a target (symbol qualified name or file path); none was provided.`,
      truncated: false,
      mode: request.mode,
      target,
      hits: [],
    };
  }

  if (
    (request.mode === 'call-path' || request.mode === 'relationship-path') &&
    !request.to?.trim()
  ) {
    return {
      status: 'error',
      summary: 'Path queries require a second endpoint: to.',
      truncated: false,
      mode: request.mode,
      target,
      hits: [],
    };
  }

  if (!(await hasCodeGraph(runtime))) {
    return unavailableQuery(
      request.mode,
      target,
      NO_GRAPH_MESSAGE,
      NO_GRAPH_SUGGESTIONS,
    );
  }

  try {
    if (request.mode === 'call-path' || request.mode === 'relationship-path') {
      const values = await runReadCalls(runtime, 'query', [
        {
          method: 'relationship-path',
          options: {
            mode: request.mode,
            target,
            to: request.to ?? '',
            repoId: request.repoId,
            maxDepth: request.maxDepth,
            maxNodes: request.maxNodes,
          },
        },
      ]);
      const path = expectWorkerValue(
        values[0],
        isPathResult,
        'relationship path',
      );
      return {
        status: 'ok',
        summary: `${request.mode}: ${path.status}; ${path.hops.length} hop(s), ${path.visitedNodes} nodes and ${path.visitedEdges} edges examined.`,
        truncated:
          path.status === 'budget-exhausted' ||
          path.hops.some((hop) => hop.evidenceTruncated),
        mode: request.mode,
        target,
        hits: [],
        path,
      };
    }
    const detailLevel: CodeGraphDetailLevel = request.detailLevel ?? 'minimal';
    let calls: CodeGraphReadCall[];
    switch (request.mode) {
      case 'file-summary':
      case 'scripts-for-file':
      case 'ipc-channel':
        calls = [
          {
            method: request.mode,
            target,
            ...(request.repoId ? { repoId: request.repoId } : {}),
          },
        ];
        break;
      case 'communities':
        calls = [
          {
            method: 'derived-stats',
            ...(request.repoId ? { repoId: request.repoId } : {}),
          },
          {
            method: 'communities',
            limit: CODE_GRAPH_DERIVED_QUERY_FETCH_CAP,
            ...(request.repoId ? { repoId: request.repoId } : {}),
          },
        ];
        break;
      case 'flows':
        calls = [
          {
            method: 'derived-stats',
            ...(request.repoId ? { repoId: request.repoId } : {}),
          },
          target === ''
            ? {
                method: 'flows',
                limit: CODE_GRAPH_DERIVED_QUERY_FETCH_CAP,
                ...(request.repoId ? { repoId: request.repoId } : {}),
              }
            : {
                method: 'flows-for-symbol',
                target,
                limit: CODE_GRAPH_DERIVED_QUERY_FETCH_CAP,
                ...(request.repoId ? { repoId: request.repoId } : {}),
              },
        ];
        break;
      case 'hubs':
        calls = [
          {
            method: 'hubs',
            limit: CODE_GRAPH_DERIVED_QUERY_FETCH_CAP,
            ...(request.repoId ? { repoId: request.repoId } : {}),
          },
        ];
        break;
      default:
        calls = [readCallForMode(request.mode, target, request.repoId)];
    }
    const rawResults = await runReadCalls(runtime, 'query', calls);

    if (request.mode === 'file-summary') {
      const rawFileSummary = rawResults[0];
      const fileSummary =
        rawFileSummary === null
          ? null
          : expectWorkerValue(
              rawFileSummary,
              isFileSummaryResult,
              'file summary',
            );
      if (fileSummary === null) {
        return {
          status: 'ok',
          summary: `File not found in code graph: ${target}`,
          truncated: false,
          mode: request.mode,
          target,
          hits: [],
        };
      }
      const totalSymbols = fileSummary.symbols.length;
      const cappedSymbols = fileSummary.symbols.slice(
        0,
        CODE_GRAPH_FILE_SUMMARY_MAX_SYMBOLS,
      );
      const truncated = totalSymbols > cappedSymbols.length;
      return {
        status: 'ok',
        summary: `${fileSummary.file}: ${totalSymbols} symbol(s), ${fileSummary.imports.length} import(s), ${fileSummary.importerCount} importer(s).`,
        truncated,
        ...(truncated ? { suggestedNextTools: ['QueryCodeGraph'] } : {}),
        mode: request.mode,
        target,
        hits: [],
        fileSummary: {
          file: fileSummary.file,
          symbols: cappedSymbols,
          imports: fileSummary.imports,
          importerCount: fileSummary.importerCount,
        },
      };
    }

    if (request.mode === 'scripts-for-file') {
      const rawScripts = expectWorkerValue(
        rawResults[0],
        (value): value is ScriptResult[] => isArrayOf(value, isScriptResult),
        'script results',
      );
      const limit = resolveDetailLimit(detailLevel, request.limit);
      const scripts = rawScripts.slice(0, limit);
      const truncated = rawScripts.length > scripts.length;
      return {
        status: 'ok',
        summary: `${target}: ${rawScripts.length} script(s)${truncated ? `, showing ${scripts.length}` : ''}.`,
        truncated,
        ...(truncated ? { suggestedNextTools: ['QueryCodeGraph'] } : {}),
        mode: request.mode,
        target,
        hits: [],
        scripts,
      };
    }

    if (request.mode === 'ipc-channel') {
      const result = expectWorkerValue(
        rawResults[0],
        isIpcChannelResult,
        'IPC channel result',
      );
      if (result.ambiguousCount > 0) {
        return {
          status: 'ok',
          summary: formatAmbiguousIpcChannelSummary(
            target,
            result.ambiguousCount,
            result.ambiguousLookup,
          ),
          truncated: false,
          mode: request.mode,
          target,
          hits: [],
          ipcChannel: {
            channel: null,
            handlers: [],
            invokers: [],
            ambiguousCount: result.ambiguousCount,
            unresolvedCallSiteCount: 0,
          },
        };
      }
      if (result.channel === null) {
        return {
          status: 'ok',
          summary: `IPC channel not found in code graph: ${target}`,
          truncated: false,
          mode: request.mode,
          target,
          hits: [],
          ipcChannel: {
            channel: null,
            handlers: [],
            invokers: [],
            ambiguousCount: 0,
            unresolvedCallSiteCount: 0,
          },
        };
      }
      const ipcLimit = resolveDetailLimit(detailLevel, request.limit);
      const handlers = result.handlers.slice(0, ipcLimit);
      const invokers = result.invokers.slice(0, ipcLimit);
      const ipcTruncated =
        result.handlers.length > handlers.length ||
        result.invokers.length > invokers.length;
      return {
        status: 'ok',
        summary:
          `${result.channel.qualifiedName}: ${result.handlers.length} handler(s), ${result.invokers.length} invoker(s)` +
          `${ipcTruncated ? `, showing ${handlers.length}/${invokers.length}` : ''}.` +
          formatUnresolvedIpcCallSiteNote(result.unresolvedCallSiteCount),
        truncated: ipcTruncated,
        ...(ipcTruncated ? { suggestedNextTools: ['QueryCodeGraph'] } : {}),
        mode: request.mode,
        target,
        hits: [],
        ipcChannel: {
          channel: result.channel,
          handlers,
          invokers,
          ambiguousCount: 0,
          unresolvedCallSiteCount: result.unresolvedCallSiteCount,
        },
      };
    }

    if (request.mode === 'communities') {
      const derivedStats = expectWorkerValue(
        rawResults[0],
        isDerivedStats,
        'derived stats',
      );
      const rawCommunities = expectWorkerValue(
        rawResults[1],
        (value): value is CodeGraphCommunityRecord[] =>
          isArrayOf(value, isCommunityRecord),
        'community results',
      );
      const limit = resolveDetailLimit(detailLevel, request.limit);
      const capped = rawCommunities.slice(0, limit);
      const truncated = rawCommunities.length > capped.length;
      const derivedNote = derivedResultNote(
        derivedStats,
        derivedStats.communityCount,
      );
      return {
        status: 'ok',
        summary: `communities: ${rawCommunities.length} result(s)${truncated ? `, showing ${capped.length}` : ''}.${derivedNote}`,
        truncated,
        ...(truncated ? { suggestedNextTools: ['QueryCodeGraph'] } : {}),
        mode: request.mode,
        target,
        hits: [],
        communities: capped.map(communityHit),
      };
    }

    if (request.mode === 'flows') {
      const derivedStats = expectWorkerValue(
        rawResults[0],
        isDerivedStats,
        'derived stats',
      );
      const rawFlows = expectWorkerValue(
        rawResults[1],
        (value): value is CodeGraphFlowRecord[] =>
          isArrayOf(value, isFlowRecord),
        'flow results',
      );
      const limit = resolveDetailLimit(detailLevel, request.limit);
      const capped = rawFlows.slice(0, limit);
      const truncated = rawFlows.length > capped.length;
      const derivedNote = derivedResultNote(
        derivedStats,
        derivedStats.flowCount,
      );
      return {
        status: 'ok',
        summary: `flows${target === '' ? '' : ` for "${target}"`}: ${rawFlows.length} result(s)${truncated ? `, showing ${capped.length}` : ''}.${derivedNote}`,
        truncated,
        ...(truncated ? { suggestedNextTools: ['QueryCodeGraph'] } : {}),
        mode: request.mode,
        target,
        hits: [],
        flows: capped.map(flowHit),
      };
    }

    if (request.mode === 'hubs') {
      const rawHubs = expectWorkerValue(
        rawResults[0],
        (value): value is CodeGraphSymbolDegreeSummary[] =>
          isArrayOf(value, isSymbolDegreeSummary),
        'hub results',
      );
      const limit = resolveDetailLimit(detailLevel, request.limit);
      const capped = rawHubs.slice(0, limit);
      const truncated = rawHubs.length > capped.length;
      return {
        status: 'ok',
        summary: `hubs: ${rawHubs.length} result(s)${truncated ? `, showing ${capped.length}` : ''}.`,
        truncated,
        ...(truncated ? { suggestedNextTools: ['QueryCodeGraph'] } : {}),
        mode: request.mode,
        target,
        hits: capped.map(hubHit),
      };
    }

    const mode = request.mode;
    const rawHits = hitsForMode(mode, rawResults[0]);
    const limit = resolveDetailLimit(detailLevel, request.limit);
    const hits = rawHits.slice(0, limit);
    const truncated = rawHits.length > hits.length;
    return {
      status: 'ok',
      summary: `${mode} for "${target}": ${rawHits.length} result(s)${truncated ? `, showing ${hits.length}` : ''}.`,
      truncated,
      ...(truncated ? { suggestedNextTools: ['QueryCodeGraph'] } : {}),
      mode,
      target,
      hits,
    };
  } catch (error) {
    return {
      status: 'error',
      summary: `Failed to query code graph: ${errorMessage(error)}`,
      truncated: false,
      mode: request.mode,
      target,
      hits: [],
    };
  }
}

async function searchCodeGraph(
  runtime: CodeGraphAgentToolHost,
  request: CodeGraphSearchRequest,
): Promise<CodeGraphSearchResultPayload> {
  const rejection = runtime.rejection('SearchCodeGraph');
  if (rejection !== null) {
    return unavailableSearch(rejection);
  }

  if (!(await hasCodeGraph(runtime))) {
    return unavailableSearch(NO_GRAPH_MESSAGE, NO_GRAPH_SUGGESTIONS);
  }

  try {
    const detailLevel: CodeGraphDetailLevel = request.detailLevel ?? 'minimal';
    const limit = resolveDetailLimit(detailLevel, request.limit);
    const results = await runReadCalls(runtime, 'search', [
      { method: 'search', query: request.query, limit: limit + 1 },
    ]);
    const rawResults = expectWorkerValue(
      results[0],
      (
        value,
      ): value is Array<{
        qualifiedName: string;
        kind: string;
        filePath: string;
        lineStart: number;
        matchKind?: CodeGraphSymbolHit['matchKind'];
      }> => isArrayOf(value, isSearchResult),
      'search results',
    );
    const capped = rawResults.slice(0, limit);
    const truncated = rawResults.length > capped.length;
    const hits: CodeGraphSymbolHit[] = capped.map((result) => ({
      qualifiedName: result.qualifiedName,
      kind: result.kind,
      filePath: result.filePath,
      line: result.lineStart,
      ...(result.matchKind ? { matchKind: result.matchKind } : {}),
    }));
    return {
      status: 'ok',
      summary: `Search "${request.query}": ${hits.length} result(s)${truncated ? ' (more available)' : ''}.`,
      truncated,
      ...(truncated ? { suggestedNextTools: ['SearchCodeGraph'] } : {}),
      hits,
    };
  } catch (error) {
    return {
      status: 'error',
      summary: `Failed to search code graph: ${errorMessage(error)}`,
      truncated: false,
      hits: [],
    };
  }
}

async function explainCodeSymbol(
  runtime: CodeGraphAgentToolHost,
  request: CodeGraphExplainRequest,
): Promise<CodeGraphExplainResult> {
  const rejection = runtime.rejection('ExplainCodeSymbol');
  if (rejection !== null) {
    return unavailableExplain(rejection);
  }

  if (!(await hasCodeGraph(runtime))) {
    return unavailableExplain(NO_GRAPH_MESSAGE, NO_GRAPH_SUGGESTIONS);
  }

  try {
    const repo = request.repoId ? { repoId: request.repoId } : {};
    const results = await runReadCalls(runtime, 'explain', [
      { method: 'symbol-detail', target: request.qualifiedName, ...repo },
      { method: 'callers', target: request.qualifiedName, ...repo },
      { method: 'callees', target: request.qualifiedName, ...repo },
      { method: 'tests-for', target: request.qualifiedName, ...repo },
      {
        method: 'flows-for-symbol',
        target: request.qualifiedName,
        limit: CODE_GRAPH_DERIVED_QUERY_FETCH_CAP,
        ...repo,
      },
      {
        method: 'community-for-symbol',
        target: request.qualifiedName,
        ...repo,
      },
    ]);
    const detail =
      results[0] === null
        ? null
        : expectWorkerValue(results[0], isExplainSymbol, 'symbol detail');
    const rawCallers = expectWorkerValue(
      results[1],
      (value): value is CodeGraphSymbolHit[] =>
        isArrayOf(value, isCodeGraphSymbolHit),
      'caller results',
    );
    const rawCallees = expectWorkerValue(
      results[2],
      (value): value is CodeGraphSymbolHit[] =>
        isArrayOf(value, isCodeGraphSymbolHit),
      'callee results',
    );
    const rawTests = expectWorkerValue(
      results[3],
      isStringArray,
      'test results',
    );
    const rawFlows = expectWorkerValue(
      results[4],
      (value): value is CodeGraphFlowRecord[] => isArrayOf(value, isFlowRecord),
      'flow results',
    );
    const community =
      results[5] === null
        ? null
        : expectWorkerValue(results[5], isCommunityRecord, 'community result');
    if (detail === null) {
      return {
        status: 'ok',
        summary: `Symbol not found in code graph: ${request.qualifiedName}`,
        truncated: false,
        callers: [],
        callees: [],
        tests: [],
        community: null,
        flows: [],
      };
    }

    const callers = rawCallers.slice(0, CODE_GRAPH_TOOL_DEFAULT_RESULTS);
    const callees = rawCallees.slice(0, CODE_GRAPH_TOOL_DEFAULT_RESULTS);
    const tests = rawTests.slice(0, CODE_GRAPH_TOOL_DEFAULT_RESULTS);
    const flows = rawFlows.slice(0, CODE_GRAPH_EXPLAIN_MAX_FLOWS);
    const truncated =
      rawCallers.length > callers.length ||
      rawCallees.length > callees.length ||
      rawTests.length > tests.length ||
      rawFlows.length > flows.length;

    return {
      status: 'ok',
      summary: `${detail.qualifiedName} (${detail.kind}): ${rawCallers.length} caller(s), ${rawCallees.length} callee(s), ${rawTests.length} test(s).`,
      truncated,
      ...(truncated ? { suggestedNextTools: ['QueryCodeGraph'] } : {}),
      symbol: detail,
      callers,
      callees,
      tests,
      community: community === null ? null : communityHit(community),
      flows: flows.map(flowHit),
    };
  } catch (error) {
    return {
      status: 'error',
      summary: `Failed to explain code symbol: ${errorMessage(error)}`,
      truncated: false,
      callers: [],
      callees: [],
      tests: [],
      community: null,
      flows: [],
    };
  }
}

async function getImpactRadius(
  runtime: CodeGraphAgentToolHost,
  request: CodeGraphImpactRequest,
): Promise<CodeGraphImpactResult> {
  const rejection = runtime.rejection('GetImpactRadius');
  if (rejection !== null) {
    return unavailableImpact(rejection);
  }

  if (!(await hasCodeGraph(runtime))) {
    return unavailableImpact(NO_GRAPH_MESSAGE, NO_GRAPH_SUGGESTIONS);
  }

  try {
    const maxDepth = clamp(
      request.maxDepth ?? CODE_GRAPH_IMPACT_DEFAULT_DEPTH,
      1,
      CODE_GRAPH_IMPACT_MAX_DEPTH,
    );
    const maxNodes = clamp(
      request.maxNodes ?? CODE_GRAPH_IMPACT_DEFAULT_NODES,
      1,
      CODE_GRAPH_IMPACT_MAX_NODES,
    );
    const detailLevel: CodeGraphDetailLevel = request.detailLevel ?? 'minimal';
    const responseLimit =
      detailLevel === 'standard' ? maxNodes : CODE_GRAPH_TOOL_MINIMAL_RESULTS;
    const results = await runReadCalls(runtime, 'impact-radius', [
      {
        method: 'impact-radius',
        target: request.target,
        options: {
          maxDepth,
          maxNodes: Math.min(responseLimit + 1, maxNodes + 1),
        },
      },
    ]);
    const raw = expectWorkerValue(
      results[0],
      (
        value,
      ): value is Array<{
        qualifiedName: string;
        kind: string;
        filePath: string;
        depth: number;
      }> => isArrayOf(value, isImpactEntry),
      'impact-radius results',
    );
    const impacted = raw.slice(0, responseLimit).map((entry) => ({
      qualifiedName: entry.qualifiedName,
      kind: entry.kind,
      filePath: entry.filePath,
      line: null,
      depth: entry.depth,
    }));
    const truncated = raw.length > impacted.length;
    return {
      status: 'ok',
      summary: `Impact radius for "${request.target}" (depth ≤ ${maxDepth}): ${impacted.length} symbol(s)${truncated ? ' (more available)' : ''}.`,
      truncated,
      ...(truncated ? { suggestedNextTools: ['GetImpactRadius'] } : {}),
      impacted,
      maxDepth,
    };
  } catch (error) {
    return {
      status: 'error',
      summary: `Failed to compute impact radius: ${errorMessage(error)}`,
      truncated: false,
      impacted: [],
      maxDepth: 0,
    };
  }
}

async function detectChangedSymbols(
  runtime: CodeGraphAgentToolHost,
  request: DetectChangedSymbolsRequest,
): Promise<DetectChangedSymbolsResult> {
  const rejection = runtime.rejection('DetectChangedSymbols');
  if (rejection !== null) {
    return unavailableDetect(rejection);
  }

  if (!(await hasCodeGraph(runtime))) {
    return unavailableDetect(NO_GRAPH_MESSAGE, NO_GRAPH_SUGGESTIONS);
  }

  try {
    const repositories = await runtime.repositories();
    const resolvedRepo = resolveTargetRepository(repositories, request.repoId);
    if ('error' in resolvedRepo) {
      return errorDetect(resolvedRepo.error);
    }
    const { repository } = resolvedRepo;

    const baseRefOutcome = await resolveBaseRef(
      runtime,
      repository.rootPath,
      request.baseRef,
    );
    if ('error' in baseRefOutcome) {
      return errorDetect(baseRefOutcome.error);
    }
    const { baseRef } = baseRefOutcome;
    const result = await runReadTask(runtime, 'detect-changed', {
      kind: 'detect-changed',
      repoId: repository.repoId,
      baseRef,
    });
    if (result.kind !== 'detect-changed') {
      throw new Error('Code graph read worker returned an unexpected result');
    }
    const { changed, unmatchedFiles, lastBuildAt } = result.value;

    const detailLevel: CodeGraphDetailLevel = request.detailLevel ?? 'minimal';
    const { items: capped, truncated } = capList(
      changed,
      detailLevel,
      CODE_GRAPH_CHANGE_DETAIL_MAX_ITEMS,
    );

    return {
      status: 'ok',
      summary:
        `Detected ${changed.length} changed symbol(s) vs ${baseRef}` +
        `${repoNameSuffix(repositories, repository.repoId)}` +
        `${truncated ? `, showing ${capped.length}` : ''}.`,
      truncated,
      ...(truncated
        ? {
            suggestedNextTools: ['CompareChangeImpact', 'GetReviewContext'],
          }
        : {}),
      baseRef,
      lastBuildAt,
      changed: capped.map(toChangedSymbolPayload),
      unmatchedFiles,
    };
  } catch (error) {
    return errorDetect(
      `Failed to detect changed symbols: ${errorMessage(error)}`,
    );
  }
}

async function compareChangeImpact(
  runtime: CodeGraphAgentToolHost,
  request: CompareChangeImpactRequest,
): Promise<CompareChangeImpactResult> {
  const rejection = runtime.rejection('CompareChangeImpact');
  if (rejection !== null) {
    return unavailableCompare(rejection);
  }

  if (!(await hasCodeGraph(runtime))) {
    return unavailableCompare(NO_GRAPH_MESSAGE, NO_GRAPH_SUGGESTIONS);
  }

  try {
    const repositories = await runtime.repositories();
    const resolvedRepo = resolveTargetRepository(repositories, request.repoId);
    if ('error' in resolvedRepo) {
      return errorCompare(resolvedRepo.error);
    }
    const { repository } = resolvedRepo;

    const baseRefOutcome = await resolveBaseRef(
      runtime,
      repository.rootPath,
      request.baseRef,
    );
    if ('error' in baseRefOutcome) {
      return errorCompare(baseRefOutcome.error);
    }
    const { baseRef } = baseRefOutcome;

    const maxDepth = clamp(
      request.maxDepth ?? CODE_GRAPH_IMPACT_DEFAULT_DEPTH,
      1,
      CODE_GRAPH_IMPACT_MAX_DEPTH,
    );
    const detailLevel: CodeGraphDetailLevel = request.detailLevel ?? 'minimal';
    const result = await runReadTask(runtime, 'compare-impact', {
      kind: 'change-impact',
      repoId: repository.repoId,
      baseRef,
      maxDepth,
    });
    if (result.kind !== 'change-impact') {
      throw new Error('Code graph read worker returned an unexpected result');
    }
    const { report, lastBuildAt } = result.value;

    const addedCap = capList(
      report.delta.added,
      detailLevel,
      CODE_GRAPH_CHANGE_DETAIL_MAX_ITEMS,
    );
    const removedCap = capList(
      report.delta.removed,
      detailLevel,
      CODE_GRAPH_CHANGE_DETAIL_MAX_ITEMS,
    );
    const signatureChangedCap = capList(
      report.delta.signatureChanged,
      detailLevel,
      CODE_GRAPH_CHANGE_DETAIL_MAX_ITEMS,
    );
    const impactedCap = capList(
      report.impacted,
      detailLevel,
      CODE_GRAPH_IMPACT_DEFAULT_NODES,
    );
    const impactedTestsCap = capForMinimal(report.impactedTests, detailLevel);

    const delta: CodeGraphChangeDelta = {
      addedCount: report.delta.added.length,
      removedCount: report.delta.removed.length,
      signatureChangedCount: report.delta.signatureChanged.length,
      ...(detailLevel === 'standard'
        ? {
            added: addedCap.items.map(toChangedSymbolPayload),
            removed: removedCap.items,
            signatureChanged: signatureChangedCap.items,
          }
        : {}),
    };

    const truncated =
      report.impactTruncated ||
      report.impactSeedsTruncated ||
      report.impactedTestsTruncated ||
      impactedCap.truncated ||
      impactedTestsCap.truncated ||
      (detailLevel === 'standard' &&
        (addedCap.truncated ||
          removedCap.truncated ||
          signatureChangedCap.truncated));

    return {
      status: 'ok',
      summary:
        `Change impact vs ${baseRef}${repoNameSuffix(repositories, repository.repoId)}: ` +
        `+${delta.addedCount} added, -${delta.removedCount} removed, ` +
        `${delta.signatureChangedCount} signature change(s); ` +
        `${report.impacted.length} impacted symbol(s), risk ${report.risk.level}${staleRiskInputsNote(report.risk)}.`,
      truncated,
      ...(truncated ? { suggestedNextTools: ['GetReviewContext'] } : {}),
      baseRef,
      lastBuildAt,
      delta,
      impacted: impactedCap.items.map(toImpactHitPayload),
      impactedTests: impactedTestsCap.items,
      risk: report.risk,
    };
  } catch (error) {
    return errorCompare(
      `Failed to compare change impact: ${errorMessage(error)}`,
    );
  }
}

async function getReviewContext(
  runtime: CodeGraphAgentToolHost,
  request: GetReviewContextRequest,
): Promise<GetReviewContextResult> {
  const rejection = runtime.rejection('GetReviewContext');
  if (rejection !== null) {
    return unavailableReview(rejection);
  }

  if (!(await hasCodeGraph(runtime))) {
    return unavailableReview(NO_GRAPH_MESSAGE, NO_GRAPH_SUGGESTIONS);
  }

  try {
    const repositories = await runtime.repositories();
    const resolvedRepo = resolveTargetRepository(repositories, request.repoId);
    if ('error' in resolvedRepo) {
      return errorReview(resolvedRepo.error);
    }
    const { repository } = resolvedRepo;

    const baseRefOutcome = await resolveBaseRef(
      runtime,
      repository.rootPath,
      request.baseRef,
    );
    if ('error' in baseRefOutcome) {
      return errorReview(baseRefOutcome.error);
    }
    const { baseRef } = baseRefOutcome;
    const detailLevel: CodeGraphDetailLevel = request.detailLevel ?? 'minimal';
    const result = await runReadTask(runtime, 'review-context', {
      kind: 'change-impact',
      repoId: repository.repoId,
      baseRef,
    });
    if (result.kind !== 'change-impact') {
      throw new Error('Code graph read worker returned an unexpected result');
    }
    const { report, lastBuildAt } = result.value;

    const changedSymbolsCap = capList(
      report.reviewContext.changedSymbols,
      detailLevel,
      CODE_GRAPH_CHANGE_DETAIL_MAX_ITEMS,
    );
    const impactedFilesCap = capForMinimal(
      report.reviewContext.impactedFiles,
      detailLevel,
    );
    const impactedTestsCap = capForMinimal(report.impactedTests, detailLevel);
    const testGapsCap = capForMinimal(
      report.reviewContext.testGaps,
      detailLevel,
    );
    const reviewPrioritiesCap = capForMinimal(
      report.reviewContext.reviewPriorities,
      detailLevel,
    );

    const truncated =
      changedSymbolsCap.truncated ||
      impactedFilesCap.truncated ||
      impactedTestsCap.truncated ||
      testGapsCap.truncated ||
      reviewPrioritiesCap.truncated ||
      report.reviewContext.impactedFilesTruncated ||
      report.impactedTestsTruncated ||
      report.impactSeedsTruncated ||
      report.reviewContext.testGapsTruncated ||
      report.reviewContext.reviewPrioritiesTruncated;

    return {
      status: 'ok',
      summary:
        `Review context vs ${baseRef}${repoNameSuffix(repositories, repository.repoId)}: ` +
        `${report.reviewContext.changedSymbols.length} changed symbol(s), ` +
        `${report.reviewContext.testGaps.length} test gap(s), risk ${report.risk.level}${staleRiskInputsNote(report.risk)}.`,
      truncated,
      ...(truncated ? { suggestedNextTools: ['CompareChangeImpact'] } : {}),
      baseRef,
      lastBuildAt,
      changedSymbols: changedSymbolsCap.items,
      impactedFiles: impactedFilesCap.items,
      impactedTests: impactedTestsCap.items,
      testGaps: testGapsCap.items,
      reviewPriorities: reviewPrioritiesCap.items,
      risk: report.risk,
    };
  } catch (error) {
    return errorReview(
      `Failed to build review context: ${errorMessage(error)}`,
    );
  }
}

export type CodeGraphAgentToolKey =
  | 'get_code_graph_context'
  | 'build_or_update_code_graph'
  | 'query_code_graph'
  | 'search_code_graph'
  | 'explain_code_symbol'
  | 'get_impact_radius'
  | 'detect_changed_symbols'
  | 'compare_change_impact'
  | 'get_review_context';

export interface CodeGraphAgentToolText {
  text: string;
  isError?: boolean;
}

interface ToolSchema<Request> {
  safeParse(
    value: unknown,
  ): { success: true; data: Request } | { success: false };
}

export async function executeCodeGraphAgentTool(
  key: CodeGraphAgentToolKey,
  rawArgs: unknown,
  host: CodeGraphAgentToolHost | null,
  invalidArguments: (toolName: string) => CodeGraphAgentToolText,
): Promise<CodeGraphAgentToolText> {
  if (host !== null && !host.available())
    return { text: CODE_GRAPH_UNAVAILABLE_MESSAGE, isError: true };
  const run = async <Request>(
    toolName: string,
    schema: ToolSchema<Request>,
    execute: (
      runtime: CodeGraphAgentToolHost,
      request: Request,
    ) => Promise<{ status: string }>,
  ): Promise<CodeGraphAgentToolText> => {
    const parsed = schema.safeParse(rawArgs);
    if (!parsed.success) return invalidArguments(toolName);
    if (host === null)
      return {
        text: `${toolName} is only available for worktree chats.`,
        isError: true,
      };
    const result = await execute(host, parsed.data);
    return {
      text: JSON.stringify(result, null, 2),
      isError: result.status === 'error',
    };
  };
  switch (key) {
    case 'get_code_graph_context':
      return run(
        'GetCodeGraphContext',
        getCodeGraphContextSchema,
        getCodeGraphContext,
      );
    case 'build_or_update_code_graph': {
      let unavailable = false;
      const built = await run(
        'BuildOrUpdateCodeGraph',
        buildOrUpdateCodeGraphSchema,
        async (runtime) => {
          const result = await buildOrUpdateCodeGraph(runtime);
          unavailable =
            result.status === 'unavailable' &&
            result.summary === CODE_GRAPH_UNAVAILABLE_MESSAGE;
          return result;
        },
      );
      return unavailable
        ? { text: CODE_GRAPH_UNAVAILABLE_MESSAGE, isError: true }
        : built;
    }
    case 'query_code_graph':
      return run('QueryCodeGraph', queryCodeGraphSchema, queryCodeGraph);
    case 'search_code_graph':
      return run('SearchCodeGraph', searchCodeGraphSchema, searchCodeGraph);
    case 'explain_code_symbol':
      return run(
        'ExplainCodeSymbol',
        explainCodeSymbolSchema,
        explainCodeSymbol,
      );
    case 'get_impact_radius':
      return run('GetImpactRadius', getImpactRadiusSchema, getImpactRadius);
    case 'detect_changed_symbols':
      return run(
        'DetectChangedSymbols',
        detectChangedSymbolsSchema,
        detectChangedSymbols,
      );
    case 'compare_change_impact':
      return run(
        'CompareChangeImpact',
        compareChangeImpactSchema,
        compareChangeImpact,
      );
    case 'get_review_context':
      return run('GetReviewContext', getReviewContextSchema, getReviewContext);
  }
}
