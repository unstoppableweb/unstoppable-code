export const CODE_GRAPH_SCHEMA_VERSION = 6;
export const CODE_GRAPH_EXTRACTOR_VERSION = 7;
export const CODE_GRAPH_MAX_FILE_BYTES = 2 * 1024 * 1024;

export const CODE_GRAPH_SYMBOL_KINDS = [
  'file',
  'class',
  'interface',
  'type',
  'enum',
  'function',
  'method',
  'variable',
  'module',
  'doc_section',
  'dependency',
  'script',
  'config',
  'rationale',
  'ipc_channel',
  'mcp_tool',
  'workflow',
  'workflow_job',
] as const;
export type CodeGraphSymbolKind = (typeof CODE_GRAPH_SYMBOL_KINDS)[number];

export const CODE_GRAPH_EDGE_KINDS = [
  'CONTAINS',
  'CALLS',
  'IMPORTS_FROM',
  'REFERENCES',
  'TESTED_BY',
  'DOCUMENTS',
  'DECLARES_DEPENDENCY',
  'DECLARES_SCRIPT',
  'CONFIGURES',
  'RATIONALE_FOR',
  'IPC_HANDLES',
  'IPC_INVOKES',
  'DECLARES_MCP_TOOL',
  'USES_PIPELINE_ACTION',
] as const;
export type CodeGraphEdgeKind = (typeof CODE_GRAPH_EDGE_KINDS)[number];

export const CODE_GRAPH_CONFIDENCE_TIERS = [
  'EXTRACTED',
  'RESOLVED',
  'INFERRED',
  'AMBIGUOUS',
] as const;
export type CodeGraphConfidenceTier =
  (typeof CODE_GRAPH_CONFIDENCE_TIERS)[number];

export const CODE_GRAPH_PARSE_STATUSES = [
  'parsed',
  'failed',
  'skipped_too_large',
] as const;
export type CodeGraphParseStatus = (typeof CODE_GRAPH_PARSE_STATUSES)[number];

export interface CodeGraphRepositoryInput {
  repoId: string;
  rootPath: string;
}

export interface CodeGraphFileRecord {
  id: string;
  repositoryId: string;
  relativePath: string;
  absolutePath: string;
  language: string | null;
  contentHash: string | null;
  sizeBytes: number;
  mtimeNs: string;
  lineCount: number | null;
  grammarId: string | null;
  grammarAbi: number | null;
  parseStatus: CodeGraphParseStatus;
  hasErrors: boolean;
  updatedAt: number;
}

export interface CodeGraphSymbolRecord {
  id: string;
  repositoryId: string;
  fileId: string;
  kind: CodeGraphSymbolKind;
  name: string;
  qualifiedName: string;
  parentSymbolId: string | null;
  lineStart: number;
  lineEnd: number;
  byteStart: number;
  byteEnd: number;
  signature: string | null;
  exported: boolean;
  isTest: boolean;
  extra: Record<string, unknown>;
}

export interface CodeGraphEdgeRecord {
  id: string;
  repositoryId: string;
  kind: CodeGraphEdgeKind;
  sourceSymbolId: string | null;
  targetSymbolId: string | null;
  sourceFileId: string;
  targetRef: string | null;
  line: number | null;
  confidenceTier: CodeGraphConfidenceTier;
  confidenceScore: number;
  resolverId: string | null;
  evidence: Record<string, unknown>;
}

export type CodeGraphEdgeLink = Pick<
  CodeGraphEdgeRecord,
  'kind' | 'sourceSymbolId' | 'targetSymbolId'
>;

export interface CodeGraphFileFacts {
  file: CodeGraphFileRecord;
  symbols: CodeGraphSymbolRecord[];
  edges: CodeGraphEdgeRecord[];
}

export interface CodeGraphBuildOptions {
  computeDerived?: boolean;
  verifyContent?: boolean;
  forceReparse?: boolean;
  deferDerived?: boolean;
  prelude?: CodeGraphBuildPrelude;
}

export interface CodeGraphBuildPrelude {
  queueWaitMs?: number;
  fingerprintMs?: number;
  seedCopyMs?: number;
  fusionMs?: number;
  firstGraphRequestedAt?: number;
}

export interface CodeGraphResolverTimings {
  resetMs: number;
  importsMs: number;
  configExtendsMs: number;
  docLinksMs: number;
  ipcMs: number;
  workflowActionsMs: number;
  callsMs: number;
  testsMs: number;
}

export interface CodeGraphBuildTimings extends Omit<
  CodeGraphBuildPrelude,
  'firstGraphRequestedAt'
> {
  prepareMs: number;
  scanMs: number;
  hashMs: number;
  parseMs: number;
  resolveMs?: CodeGraphResolverTimings;
  ftsMs?: number;
  derivedMs?: number;
  diagnosticsMs: number;
  commitMs: number;
  finalizeMs?: number;
  rowsWritten: number;
  walStartBytes?: number;
  peakWalBytes?: number;
  peakRssBytes?: number;
  timeToFirstGraphMs?: number;
}

export interface CodeGraphDerivedRepoStats {
  repoId: string;
  computed: boolean;
  communityCount: number;
  flowCount: number;
  communitiesSkipped: boolean;
  flowsGlobalCapReached: boolean;
  warnings: string[];
}

export interface CodeGraphCustomLanguageDiagnostic {
  entryId: string | null;
  index: number;
  message: string;
}

export interface CodeGraphLoadedCustomLanguage {
  index: number;
  id: string;
  extensions: string[];
  abiVersion: number;
}

export interface CodeGraphCustomLanguagesReport {
  configPath: string;
  loaded: CodeGraphLoadedCustomLanguage[];
  diagnostics: CodeGraphCustomLanguageDiagnostic[];
}

export interface CodeGraphCustomLanguageFingerprint {
  value: string;
  configPresent: boolean;
}

export interface CodeGraphBuildResult {
  filesScanned: number;
  filesParsed: number;
  filesUnchanged: number;
  filesSkipped: number;
  filesRemoved: number;
  parseFailures: number;
  filesUnreadable?: number;
  symbolCount: number;
  edgeCount: number;
  durationMs: number;
  derived: CodeGraphDerivedRepoStats[];
  customLanguages: CodeGraphCustomLanguagesReport | null;
  factsChanged?: boolean;
  lastBuildAt?: number;
  timings?: CodeGraphBuildTimings;
  derivedDeferred?: true;
}

export interface CodeGraphRepositoryStatus {
  repoId: string;
  rootPath: string;
  gitHead: string | null;
  fileCount: number;
}

export interface CodeGraphRepositoryDiagnostics {
  symbolCount: number;
  edgeCount: number;
  communityLimits: {
    symbolResolution: number;
    fileProjection: number;
    maxSymbols: number;
    maxEdges: number;
  };
  repoId: string;
  eligibleFiles: number;
  unsupportedFiles: number;
  excludedFiles: number;
  examples: string[];
  filesWithErrors: number;
  oversizedFiles: number;
  communityStatus:
    | 'complete'
    | 'coarse'
    | 'skipped'
    | 'failed'
    | 'not-computed'
    | 'stale';
  flowStatus: 'complete' | 'partial' | 'failed' | 'not-computed' | 'stale';
  warnings: string[];
  edges: Array<{
    kind: string;
    language: string;
    reason: string;
    count: number;
  }>;
}

export interface CodeGraphDiagnostics {
  freshness: 'stat' | 'content' | 'reparsed';
  recordedAt: number;
  repositories: CodeGraphRepositoryDiagnostics[];
}

export interface CodeGraphStatus {
  diagnostics?: CodeGraphDiagnostics | null;
  schemaVersion: number;
  extractorVersion: number;
  repositories: CodeGraphRepositoryStatus[];
  symbolCount: number;
  edgeCount: number;
  unresolvedEdgeCount: number;
  filesWithErrors: number;
  lastBuildAt: number | null;
  communityCount: number;
  flowCount: number;
  derivedAt: number | null;
  customLanguages: CodeGraphCustomLanguagesReport | null;
}

export interface CodeGraphSearchResult {
  matchKind?: 'exact' | 'prefix' | 'token-prefix' | 'fragment';
  symbolId: string;
  name: string;
  qualifiedName: string;
  kind: string;
  filePath: string;
  lineStart: number;
}

export interface CodeGraphCommunityRecord {
  id: string;
  repositoryId: string;
  label: string;
  cohesion: number;
  size: number;
  fingerprint: string;
  extra: Record<string, unknown>;
}

export interface CodeGraphCommunityMembershipRecord {
  communityId: string;
  symbolId: string;
}

export interface CodeGraphFlowRecord {
  id: string;
  repositoryId: string;
  entrySymbolId: string;
  name: string;
  criticality: number;
  symbolCount: number;
  fileSpread: number;
  maxDepth: number;
  extra: Record<string, unknown>;
}

export interface CodeGraphFlowMembershipRecord {
  flowId: string;
  symbolId: string;
  depth: number;
}
