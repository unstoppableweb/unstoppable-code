import { SqliteResolutionDependencyWriter } from '../resolve/resolution-dependency-store';
import type {
  CodeGraphCommunityMembershipRecord,
  CodeGraphCommunityRecord,
  CodeGraphConfidenceTier,
  CodeGraphEdgeKind,
  CodeGraphEdgeLink,
  CodeGraphEdgeRecord,
  CodeGraphFileFacts,
  CodeGraphFileRecord,
  CodeGraphFlowMembershipRecord,
  CodeGraphFlowRecord,
  CodeGraphSymbolKind,
  CodeGraphSymbolRecord,
} from '../types/code-graph';
import {
  CODE_GRAPH_CONFIDENCE_TIERS,
  CODE_GRAPH_EDGE_KINDS,
  CODE_GRAPH_PARSE_STATUSES,
  CODE_GRAPH_SYMBOL_KINDS,
} from '../types/code-graph';
import { repositoryRowId } from '../ids';
import {
  deleteSymbolFtsForFiles,
  deleteSymbolFtsForRepository,
  invalidateSymbolFtsMapping,
  replaceSymbolFtsForFiles,
} from './fts';
import {
  cachedStatement,
  getMetadataValue,
  isRecord,
  optionalNumber,
  optionalString,
  requireNumber,
  requireRow,
  requireString,
  withImmediateTransaction,
  type CodeGraphDatabase,
  type CodeGraphStatement,
} from './database';

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function narrowEnum<T extends string>(
  value: string,
  allowed: readonly T[],
  label: string,
): T {
  for (const candidate of allowed) {
    if (candidate === value) {
      return candidate;
    }
  }
  throw new Error(`Unexpected ${label}: ${value}`);
}

export function symbolFromRow(value: unknown): CodeGraphSymbolRecord {
  const row = requireRow(value);
  return {
    id: requireString(row, 'id'),
    repositoryId: requireString(row, 'repository_id'),
    fileId: requireString(row, 'file_id'),
    kind: narrowEnum(
      requireString(row, 'kind'),
      CODE_GRAPH_SYMBOL_KINDS,
      'symbol kind',
    ),
    name: requireString(row, 'name'),
    qualifiedName: requireString(row, 'qualified_name'),
    parentSymbolId: optionalString(row, 'parent_symbol_id'),
    lineStart: requireNumber(row, 'line_start'),
    lineEnd: requireNumber(row, 'line_end'),
    byteStart: requireNumber(row, 'byte_start'),
    byteEnd: requireNumber(row, 'byte_end'),
    signature: optionalString(row, 'signature'),
    exported: requireNumber(row, 'exported') === 1,
    isTest: requireNumber(row, 'is_test') === 1,
    extra: parseJsonObject(requireString(row, 'extra_json')),
  };
}

export function edgeFromRow(value: unknown): CodeGraphEdgeRecord {
  const row = requireRow(value);
  return {
    id: requireString(row, 'id'),
    repositoryId: requireString(row, 'repository_id'),
    kind: narrowEnum(
      requireString(row, 'kind'),
      CODE_GRAPH_EDGE_KINDS,
      'edge kind',
    ),
    sourceSymbolId: optionalString(row, 'source_symbol_id'),
    targetSymbolId: optionalString(row, 'target_symbol_id'),
    sourceFileId: requireString(row, 'source_file_id'),
    targetRef: optionalString(row, 'target_ref'),
    line: optionalNumber(row, 'line'),
    confidenceTier: narrowEnum(
      requireString(row, 'confidence_tier'),
      CODE_GRAPH_CONFIDENCE_TIERS,
      'confidence tier',
    ),
    confidenceScore: requireNumber(row, 'confidence_score'),
    resolverId: optionalString(row, 'resolver_id'),
    evidence: parseJsonObject(requireString(row, 'evidence_json')),
  };
}

export function fileFromRow(value: unknown): CodeGraphFileRecord {
  const row = requireRow(value);
  return {
    id: requireString(row, 'id'),
    repositoryId: requireString(row, 'repository_id'),
    relativePath: requireString(row, 'relative_path'),
    absolutePath: requireString(row, 'absolute_path'),
    language: optionalString(row, 'language'),
    contentHash: optionalString(row, 'content_hash'),
    sizeBytes: requireNumber(row, 'size_bytes'),
    mtimeNs: requireString(row, 'mtime_ns'),
    lineCount: optionalNumber(row, 'line_count'),
    grammarId: optionalString(row, 'grammar_id'),
    grammarAbi: optionalNumber(row, 'grammar_abi'),
    parseStatus: narrowEnum(
      requireString(row, 'parse_status'),
      CODE_GRAPH_PARSE_STATUSES,
      'parse status',
    ),
    hasErrors: requireNumber(row, 'has_errors') === 1,
    updatedAt: requireNumber(row, 'updated_at'),
  };
}

const SYMBOL_COLUMNS =
  'id, repository_id, file_id, kind, name, qualified_name, parent_symbol_id, line_start, line_end, byte_start, byte_end, signature, exported, is_test, extra_json';
const EDGE_COLUMNS =
  'id, repository_id, kind, source_symbol_id, target_symbol_id, source_file_id, target_ref, line, confidence_tier, confidence_score, resolver_id, evidence_json';

const SYMBOL_SELECT = `SELECT s.id, r.repo_id AS repository_id, s.file_id, s.kind, s.name, s.qualified_name, s.parent_symbol_id, s.line_start, s.line_end, s.byte_start, s.byte_end, s.signature, s.exported, s.is_test, s.extra_json
   FROM symbols s JOIN repositories r ON r.id = s.repository_id`;
const EDGE_SELECT = `SELECT e.id, r.repo_id AS repository_id, e.kind, e.source_symbol_id, e.target_symbol_id, e.source_file_id, e.target_ref, e.line, e.confidence_tier, e.confidence_score, e.resolver_id, e.evidence_json
   FROM edges e JOIN repositories r ON r.id = e.repository_id`;
const FILE_SELECT = `SELECT f.id, r.repo_id AS repository_id, f.relative_path, f.absolute_path, f.language, f.content_hash, f.size_bytes, f.mtime_ns, f.line_count, f.grammar_id, f.grammar_abi, f.parse_status, f.has_errors, f.updated_at
   FROM files f JOIN repositories r ON r.id = f.repository_id`;

const FILES_PAGE_FIRST_SQL = `${FILE_SELECT} WHERE f.repository_id = ?
   ORDER BY f.relative_path LIMIT ?`;
export const FILES_PAGE_AFTER_SQL = `${FILE_SELECT} WHERE f.repository_id = ? AND f.relative_path > ?
   ORDER BY f.relative_path LIMIT ?`;
const SYMBOLS_PAGE_SELECT = `SELECT s.qualified_name, s.kind, s.signature, f.relative_path
   FROM symbols s JOIN files f ON f.id = s.file_id`;
const SYMBOLS_PAGE_FIRST_SQL = `${SYMBOLS_PAGE_SELECT} WHERE s.repository_id = ?
   ORDER BY s.qualified_name LIMIT ?`;
export const SYMBOLS_PAGE_AFTER_SQL = `${SYMBOLS_PAGE_SELECT} WHERE s.repository_id = ? AND s.qualified_name > ?
   ORDER BY s.qualified_name LIMIT ?`;

export interface CodeGraphSymbolSummary {
  qualifiedName: string;
  kind: CodeGraphSymbolKind;
  signature: string | null;
  filePath: string;
}

function symbolSummaryFromRow(value: unknown): CodeGraphSymbolSummary {
  const row = requireRow(value);
  return {
    qualifiedName: requireString(row, 'qualified_name'),
    kind: narrowEnum(
      requireString(row, 'kind'),
      CODE_GRAPH_SYMBOL_KINDS,
      'symbol kind',
    ),
    signature: optionalString(row, 'signature'),
    filePath: requireString(row, 'relative_path'),
  };
}

const COMMUNITY_COLUMNS =
  'id, repository_id, label, cohesion, size, fingerprint, extra_json';
const FLOW_COLUMNS =
  'id, repository_id, entry_symbol_id, name, criticality, symbol_count, file_spread, max_depth, extra_json';

const COMMUNITY_SELECT = `SELECT c.id, r.repo_id AS repository_id, c.label, c.cohesion, c.size, c.fingerprint, c.extra_json
   FROM communities c JOIN repositories r ON r.id = c.repository_id`;
const FLOW_SELECT = `SELECT f.id, r.repo_id AS repository_id, f.entry_symbol_id, f.name, f.criticality, f.symbol_count, f.file_spread, f.max_depth, f.extra_json
   FROM flows f JOIN repositories r ON r.id = f.repository_id`;

function communityFromRow(value: unknown): CodeGraphCommunityRecord {
  const row = requireRow(value);
  return {
    id: requireString(row, 'id'),
    repositoryId: requireString(row, 'repository_id'),
    label: requireString(row, 'label'),
    cohesion: requireNumber(row, 'cohesion'),
    size: requireNumber(row, 'size'),
    fingerprint: requireString(row, 'fingerprint'),
    extra: parseJsonObject(requireString(row, 'extra_json')),
  };
}

function flowFromRow(value: unknown): CodeGraphFlowRecord {
  const row = requireRow(value);
  return {
    id: requireString(row, 'id'),
    repositoryId: requireString(row, 'repository_id'),
    entrySymbolId: requireString(row, 'entry_symbol_id'),
    name: requireString(row, 'name'),
    criticality: requireNumber(row, 'criticality'),
    symbolCount: requireNumber(row, 'symbol_count'),
    fileSpread: requireNumber(row, 'file_spread'),
    maxDepth: requireNumber(row, 'max_depth'),
    extra: parseJsonObject(requireString(row, 'extra_json')),
  };
}

function boundedListLimit(limit: number): number {
  return Math.max(1, Math.min(limit, 1000));
}

export interface CodeGraphSymbolDegreeSummary {
  qualifiedName: string;
  kind: CodeGraphSymbolKind;
  filePath: string;
  degree: number;
}

export interface CodeGraphDerivedStats {
  communityCount: number;
  flowCount: number;
  stale?: true;
}

const HOT_STATEMENTS = {
  fileById: `${FILE_SELECT} WHERE f.id = ?`,
  symbolByQualifiedName: `${SYMBOL_SELECT} WHERE s.qualified_name = ? AND s.repository_id = ?`,
  symbolsForFile: `${SYMBOL_SELECT} WHERE s.file_id = ? ORDER BY s.byte_start`,
  updateResolution:
    'UPDATE edges SET target_symbol_id = ?, confidence_tier = ?, confidence_score = ?, resolver_id = ?, evidence_json = ? WHERE id = ?',
  updateEvidence: 'UPDATE edges SET evidence_json = ? WHERE id = ?',
  touchFileStat:
    'UPDATE files SET absolute_path = ?, size_bytes = ?, mtime_ns = ?, updated_at = ? WHERE id = ?',
};

const REPLACE_FILE_SQL = `INSERT OR REPLACE INTO files (id, repository_id, relative_path, absolute_path, language, content_hash, size_bytes, mtime_ns, line_count, grammar_id, grammar_abi, parse_status, has_errors, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const DELETE_FILE_SYMBOLS_SQL = 'DELETE FROM symbols WHERE file_id = ?';
const DELETE_FILE_EDGES_SQL = 'DELETE FROM edges WHERE source_file_id = ?';
const INSERT_SYMBOL_SQL = `INSERT OR REPLACE INTO symbols (${SYMBOL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const INSERT_EDGE_SQL = `INSERT OR REPLACE INTO edges (${EDGE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export class CodeGraphStore {
  private readonly hotStatements = new Map<
    keyof typeof HOT_STATEMENTS,
    CodeGraphStatement
  >();

  private bulkSymbolFts = false;

  private prepareHot(key: keyof typeof HOT_STATEMENTS): CodeGraphStatement {
    const existing = this.hotStatements.get(key);
    if (existing !== undefined) return existing;
    const statement = this.db.prepare(HOT_STATEMENTS[key]);
    this.hotStatements.set(key, statement);
    return statement;
  }

  public constructor(
    private readonly db: CodeGraphDatabase,
    private readonly measureSymbolFts: (work: () => void) => void = (
      work,
    ): void => work(),
  ) {}

  public beginBulkSymbolFts(): void {
    if (this.bulkSymbolFts) return;
    invalidateSymbolFtsMapping(this.db);
    this.bulkSymbolFts = true;
  }

  public endBulkSymbolFts(): void {
    this.bulkSymbolFts = false;
  }

  public upsertRepository(input: {
    repoId: string;
    rootPath: string;
    gitHead: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO repositories (id, repo_id, root_path, git_head, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET root_path = excluded.root_path, git_head = excluded.git_head, updated_at = excluded.updated_at`,
      )
      .run(
        repositoryRowId(input.repoId),
        input.repoId,
        input.rootPath,
        input.gitHead,
        Date.now(),
      );
  }

  public reconcileRepositories(
    repositories: readonly {
      repoId: string;
      rootPath: string;
      gitHead: string | null;
    }[],
  ): boolean {
    const existingIds = new Set(
      this.listRepositories().map((repository) => repository.repoId),
    );
    const desiredIds = new Set(
      repositories.map((repository) => repository.repoId),
    );
    const membershipChanged =
      existingIds.size !== desiredIds.size ||
      Array.from(existingIds).some((repoId) => !desiredIds.has(repoId));

    withImmediateTransaction(this.db, () => {
      for (const repoId of Array.from(existingIds)) {
        if (desiredIds.has(repoId)) {
          continue;
        }
        new SqliteResolutionDependencyWriter(this.db).clearRepository(repoId);
        const repositoryRow = repositoryRowId(repoId);
        this.measureSymbolFts(() =>
          deleteSymbolFtsForRepository(this.db, repositoryRow),
        );
        this.db
          .prepare(
            'DELETE FROM community_memberships WHERE community_id IN (SELECT id FROM communities WHERE repository_id = ?)',
          )
          .run(repositoryRow);
        this.db
          .prepare(
            'DELETE FROM flow_memberships WHERE flow_id IN (SELECT id FROM flows WHERE repository_id = ?)',
          )
          .run(repositoryRow);
        this.db
          .prepare('DELETE FROM communities WHERE repository_id = ?')
          .run(repositoryRow);
        this.db
          .prepare('DELETE FROM flows WHERE repository_id = ?')
          .run(repositoryRow);
        this.db
          .prepare('DELETE FROM edges WHERE repository_id = ?')
          .run(repositoryRow);
        this.db
          .prepare('DELETE FROM symbols WHERE repository_id = ?')
          .run(repositoryRow);
        this.db
          .prepare('DELETE FROM files WHERE repository_id = ?')
          .run(repositoryRow);
        this.db
          .prepare('DELETE FROM repositories WHERE id = ?')
          .run(repositoryRow);
      }

      const upsert = this.db.prepare(
        `INSERT INTO repositories (id, repo_id, root_path, git_head, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET repo_id = excluded.repo_id, root_path = excluded.root_path, git_head = excluded.git_head, updated_at = excluded.updated_at`,
      );
      for (const repository of repositories) {
        upsert.run(
          repositoryRowId(repository.repoId),
          repository.repoId,
          repository.rootPath,
          repository.gitHead,
          Date.now(),
        );
      }
    });
    return membershipChanged;
  }

  public repositoryMembershipDiffers(
    repositories: readonly { repoId: string }[],
  ): boolean {
    const existingIds = new Set(
      this.listRepositories().map((repository) => repository.repoId),
    );
    const desiredIds = new Set(
      repositories.map((repository) => repository.repoId),
    );
    return (
      existingIds.size !== desiredIds.size ||
      Array.from(existingIds).some((repoId) => !desiredIds.has(repoId))
    );
  }

  public listRepositories(): Array<{
    repoId: string;
    rootPath: string;
    gitHead: string | null;
  }> {
    return this.db
      .prepare(
        'SELECT repo_id, root_path, git_head FROM repositories ORDER BY repo_id',
      )
      .all()
      .map((value) => {
        const row = requireRow(value);
        return {
          repoId: requireString(row, 'repo_id'),
          rootPath: requireString(row, 'root_path'),
          gitHead: optionalString(row, 'git_head'),
        };
      });
  }

  public listFiles(repoId: string): CodeGraphFileRecord[] {
    return this.db
      .prepare(
        `${FILE_SELECT} WHERE f.repository_id = ? ORDER BY f.relative_path`,
      )
      .all(repositoryRowId(repoId))
      .map(fileFromRow);
  }

  public listFileIndex(repoId: string): Array<{
    relativePath: string;
    sizeBytes: number;
    mtimeNs: string;
    contentHash: string | null;
    parseStatus: CodeGraphFileRecord['parseStatus'];
  }> {
    return this.db
      .prepare(
        `SELECT f.relative_path, f.size_bytes, f.mtime_ns, f.content_hash, f.parse_status FROM files f
         JOIN repositories r ON r.id = f.repository_id WHERE r.repo_id = ? ORDER BY f.relative_path`,
      )
      .all(repoId)
      .map((value) => {
        const row = requireRow(value);
        return {
          relativePath: requireString(row, 'relative_path'),
          sizeBytes: requireNumber(row, 'size_bytes'),
          mtimeNs: requireString(row, 'mtime_ns'),
          contentHash: optionalString(row, 'content_hash'),
          parseStatus: narrowEnum(
            requireString(row, 'parse_status'),
            CODE_GRAPH_PARSE_STATUSES,
            'parse status',
          ),
        };
      });
  }

  public replaceFileFacts(facts: CodeGraphFileFacts): void {
    withImmediateTransaction(this.db, () => {
      new SqliteResolutionDependencyWriter(this.db).invalidateMetadata(
        facts.file.repositoryId,
      );
      if (!this.bulkSymbolFts)
        this.measureSymbolFts(() =>
          deleteSymbolFtsForFiles(this.db, [facts.file.id]),
        );
      const repositoryRow = repositoryRowId(facts.file.repositoryId);
      cachedStatement(this.db, REPLACE_FILE_SQL).run(
        facts.file.id,
        repositoryRow,
        facts.file.relativePath,
        facts.file.absolutePath,
        facts.file.language,
        facts.file.contentHash,
        facts.file.sizeBytes,
        facts.file.mtimeNs,
        facts.file.lineCount,
        facts.file.grammarId,
        facts.file.grammarAbi,
        facts.file.parseStatus,
        facts.file.hasErrors ? 1 : 0,
        facts.file.updatedAt,
      );
      cachedStatement(this.db, DELETE_FILE_SYMBOLS_SQL).run(facts.file.id);
      cachedStatement(this.db, DELETE_FILE_EDGES_SQL).run(facts.file.id);
      this.insertSymbolRows(facts.symbols, repositoryRow);
      this.insertEdgeRows(facts.edges, repositoryRow);
      if (!this.bulkSymbolFts)
        this.measureSymbolFts(() =>
          replaceSymbolFtsForFiles(this.db, [facts.file.id]),
        );
    });
  }

  public listConfigExtendsEdges(repoId: string): CodeGraphEdgeRecord[] {
    return this.db
      .prepare(
        `${EDGE_SELECT}
      JOIN files f ON f.id = e.source_file_id
      WHERE r.repo_id = ? AND f.language = 'tsconfig' AND e.kind = 'REFERENCES'
        AND e.target_symbol_id IS NULL AND json_extract(e.evidence_json, '$.configExtends') = 1`,
      )
      .all(repoId)
      .map(edgeFromRow);
  }

  public insertSymbols(symbols: readonly CodeGraphSymbolRecord[]): void {
    withImmediateTransaction(this.db, () => {
      for (const symbol of symbols) {
        this.insertSymbolRows([symbol], repositoryRowId(symbol.repositoryId));
      }
    });
  }

  private insertSymbolRows(
    symbols: readonly CodeGraphSymbolRecord[],
    repositoryRow: string,
  ): void {
    const insertSymbol = cachedStatement(this.db, INSERT_SYMBOL_SQL);
    for (const symbol of symbols) {
      insertSymbol.run(
        symbol.id,
        repositoryRow,
        symbol.fileId,
        symbol.kind,
        symbol.name,
        symbol.qualifiedName,
        symbol.parentSymbolId,
        symbol.lineStart,
        symbol.lineEnd,
        symbol.byteStart,
        symbol.byteEnd,
        symbol.signature,
        symbol.exported ? 1 : 0,
        symbol.isTest ? 1 : 0,
        JSON.stringify(symbol.extra),
      );
    }
  }

  public insertEdges(edges: readonly CodeGraphEdgeRecord[]): void {
    withImmediateTransaction(this.db, () => {
      for (const edge of edges) {
        this.insertEdgeRows([edge], repositoryRowId(edge.repositoryId));
      }
    });
  }

  private insertEdgeRows(
    edges: readonly CodeGraphEdgeRecord[],
    repositoryRow: string,
  ): void {
    const insertEdge = cachedStatement(this.db, INSERT_EDGE_SQL);
    for (const edge of edges) {
      insertEdge.run(
        edge.id,
        repositoryRow,
        edge.kind,
        edge.sourceSymbolId,
        edge.targetSymbolId,
        edge.sourceFileId,
        edge.targetRef,
        edge.line,
        edge.confidenceTier,
        edge.confidenceScore,
        edge.resolverId,
        JSON.stringify(edge.evidence),
      );
    }
  }

  public touchFileStat(
    fileId: string,
    absolutePath: string,
    sizeBytes: number,
    mtimeNs: string,
  ): void {
    this.prepareHot('touchFileStat').run(
      absolutePath,
      sizeBytes,
      mtimeNs,
      Date.now(),
      fileId,
    );
  }

  public removeFiles(repoId: string, relativePaths: readonly string[]): void {
    if (relativePaths.length === 0) {
      return;
    }
    withImmediateTransaction(this.db, () => {
      new SqliteResolutionDependencyWriter(this.db).invalidateMetadata(repoId);
      const repositoryRow = repositoryRowId(repoId);
      const selectFile = cachedStatement(
        this.db,
        'SELECT id FROM files WHERE repository_id = ? AND relative_path = ?',
      );
      for (const relativePath of relativePaths) {
        const found = selectFile.get(repositoryRow, relativePath);
        if (found === undefined) {
          continue;
        }
        const fileId = requireString(requireRow(found), 'id');
        if (!this.bulkSymbolFts)
          this.measureSymbolFts(() =>
            deleteSymbolFtsForFiles(this.db, [fileId]),
          );
        cachedStatement(this.db, DELETE_FILE_SYMBOLS_SQL).run(fileId);
        cachedStatement(this.db, DELETE_FILE_EDGES_SQL).run(fileId);
        cachedStatement(this.db, 'DELETE FROM files WHERE id = ?').run(fileId);
      }
    });
  }

  public resetResolutions(): void {
    this.db.exec(`DELETE FROM edges WHERE resolver_id = 'test-linker';
      UPDATE edges SET target_symbol_id = NULL, confidence_tier = 'EXTRACTED',
        confidence_score = 1.0, resolver_id = NULL,
        evidence_json = json_remove(evidence_json, '$.resolvedPath', '$.via', '$.candidates')
      WHERE resolver_id IS NOT NULL OR json_type(evidence_json, '$.candidates') IS NOT NULL`);
  }

  public nullDanglingEdgeTargets(): number {
    const result = this.db
      .prepare(
        `UPDATE edges SET target_symbol_id = NULL, confidence_tier = 'EXTRACTED', confidence_score = 1.0, resolver_id = NULL
         WHERE target_symbol_id IS NOT NULL AND target_symbol_id NOT IN (SELECT id FROM symbols)`,
      )
      .run();
    return Number(result.changes);
  }

  public countSymbols(): number {
    return this.countQuery('SELECT COUNT(*) AS n FROM symbols');
  }

  public countEdges(): number {
    return this.countQuery('SELECT COUNT(*) AS n FROM edges');
  }

  public countUnresolvedEdges(): number {
    return this.countQuery(
      `SELECT COUNT(*) AS n FROM edges WHERE target_symbol_id IS NULL AND kind IN ('CALLS','IMPORTS_FROM','REFERENCES','DOCUMENTS','IPC_HANDLES','IPC_INVOKES','USES_PIPELINE_ACTION')`,
    );
  }

  public countFilesWithErrors(): number {
    return this.countQuery(
      'SELECT COUNT(*) AS n FROM files WHERE has_errors = 1',
    );
  }

  public countFiles(repoId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM files WHERE repository_id = ?')
      .get(repositoryRowId(repoId));
    return requireNumber(requireRow(row), 'n');
  }

  private countQuery(sql: string): number {
    return requireNumber(requireRow(this.db.prepare(sql).get()), 'n');
  }

  public getSymbolByQualifiedName(
    qualifiedName: string,
    repoId: string,
  ): CodeGraphSymbolRecord | null {
    const row = this.prepareHot('symbolByQualifiedName').get(
      qualifiedName,
      repositoryRowId(repoId),
    );
    return row === undefined ? null : symbolFromRow(row);
  }

  public listSymbolsByKindAndName(
    kind: CodeGraphSymbolKind,
    name: string,
    repoId: string,
  ): CodeGraphSymbolRecord[] {
    return this.db
      .prepare(
        `${SYMBOL_SELECT} WHERE s.kind = ? AND s.name = ? AND s.repository_id = ? ORDER BY s.id`,
      )
      .all(kind, name, repositoryRowId(repoId))
      .map(symbolFromRow);
  }

  public listSymbolsForRepo(repoId: string): CodeGraphSymbolRecord[] {
    return this.db
      .prepare(`${SYMBOL_SELECT} WHERE s.repository_id = ? ORDER BY s.id`)
      .all(repositoryRowId(repoId))
      .map(symbolFromRow);
  }

  public listSymbolsForFile(fileId: string): CodeGraphSymbolRecord[] {
    return this.prepareHot('symbolsForFile').all(fileId).map(symbolFromRow);
  }

  public listSymbols(repoId: string): CodeGraphSymbolSummary[] {
    return this.db
      .prepare(
        `SELECT s.qualified_name, s.kind, s.signature, f.relative_path
         FROM symbols s
         JOIN repositories r ON r.id = s.repository_id
         JOIN files f ON f.id = s.file_id
         WHERE r.repo_id = ?
         ORDER BY s.qualified_name`,
      )
      .all(repoId)
      .map((value) => {
        const row = requireRow(value);
        return {
          qualifiedName: requireString(row, 'qualified_name'),
          kind: narrowEnum(
            requireString(row, 'kind'),
            CODE_GRAPH_SYMBOL_KINDS,
            'symbol kind',
          ),
          signature: optionalString(row, 'signature'),
          filePath: requireString(row, 'relative_path'),
        };
      });
  }

  public listEdges(filter: {
    kind?: CodeGraphEdgeKind;
    unresolvedOnly?: boolean;
    sourceFileId?: string;
    repoId?: string;
  }): CodeGraphEdgeRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.kind !== undefined) {
      clauses.push('e.kind = ?');
      params.push(filter.kind);
    }
    if (filter.unresolvedOnly === true) {
      clauses.push('e.target_symbol_id IS NULL');
    }
    if (filter.sourceFileId !== undefined) {
      clauses.push('e.source_file_id = ?');
      params.push(filter.sourceFileId);
    }
    if (filter.repoId !== undefined) {
      clauses.push('e.repository_id = ?');
      params.push(repositoryRowId(filter.repoId));
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const edges: CodeGraphEdgeRecord[] = [];
    for (const row of this.db
      .prepare(`${EDGE_SELECT} ${where} ORDER BY e.id`)
      .iterate(...params)) {
      edges.push(edgeFromRow(row));
    }
    return edges;
  }

  public listEdgeLinks(repoId: string): CodeGraphEdgeLink[] {
    const links: CodeGraphEdgeLink[] = [];
    for (const value of this.db
      .prepare(
        `SELECT e.kind, e.source_symbol_id, e.target_symbol_id
         FROM edges e WHERE e.repository_id = ? ORDER BY e.id`,
      )
      .iterate(repositoryRowId(repoId))) {
      const row = requireRow(value);
      links.push({
        kind: narrowEnum(
          requireString(row, 'kind'),
          CODE_GRAPH_EDGE_KINDS,
          'edge kind',
        ),
        sourceSymbolId: optionalString(row, 'source_symbol_id'),
        targetSymbolId: optionalString(row, 'target_symbol_id'),
      });
    }
    return links;
  }

  public listFilesPage(
    repoId: string,
    afterRelativePath: string | null,
    limit: number,
  ): CodeGraphFileRecord[] {
    const repositoryRow = repositoryRowId(repoId);
    const rows =
      afterRelativePath === null
        ? this.db.prepare(FILES_PAGE_FIRST_SQL).all(repositoryRow, limit)
        : this.db
            .prepare(FILES_PAGE_AFTER_SQL)
            .all(repositoryRow, afterRelativePath, limit);
    return rows.map(fileFromRow);
  }

  public listSymbolsPage(
    repoId: string,
    afterQualifiedName: string | null,
    limit: number,
  ): CodeGraphSymbolSummary[] {
    const repositoryRow = repositoryRowId(repoId);
    const rows =
      afterQualifiedName === null
        ? this.db.prepare(SYMBOLS_PAGE_FIRST_SQL).all(repositoryRow, limit)
        : this.db
            .prepare(SYMBOLS_PAGE_AFTER_SQL)
            .all(repositoryRow, afterQualifiedName, limit);
    return rows.map(symbolSummaryFromRow);
  }

  public listEdgeSourceFileIds(repoId: string): string[] {
    return this.db
      .prepare(
        'SELECT DISTINCT e.source_file_id FROM edges e WHERE e.repository_id = ?',
      )
      .all(repositoryRowId(repoId))
      .map((value) => requireString(requireRow(value), 'source_file_id'));
  }

  public listEdgesForSourceFiles(
    repoId: string,
    sourceFileIds: readonly string[],
  ): CodeGraphEdgeRecord[] {
    if (sourceFileIds.length === 0) {
      return [];
    }
    const placeholders = sourceFileIds.map(() => '?').join(', ');
    return this.db
      .prepare(
        `${EDGE_SELECT} WHERE e.repository_id = ? AND e.source_file_id IN (${placeholders})
         ORDER BY e.id`,
      )
      .all(repositoryRowId(repoId), ...sourceFileIds)
      .map(edgeFromRow);
  }

  public listTestCallTargets(repoId: string): Array<{
    sourceFileId: string;
    targetSymbolId: string;
    testFileSymbolId: string;
  }> {
    return this.db
      .prepare(
        `
      SELECT e.source_file_id, e.target_symbol_id,
        (SELECT file_symbol.id FROM symbols file_symbol
         WHERE file_symbol.file_id = e.source_file_id AND file_symbol.kind = 'file'
         ORDER BY file_symbol.byte_start LIMIT 1) AS test_file_symbol_id
      FROM edges e
      JOIN symbols source ON source.id = e.source_symbol_id
        AND source.file_id = e.source_file_id AND source.is_test = 1
      JOIN symbols target ON target.id = e.target_symbol_id AND target.is_test = 0
      JOIN files f ON f.id = e.source_file_id
      WHERE e.repository_id = ? AND e.kind = 'CALLS'
      ORDER BY e.id
    `,
      )
      .all(repositoryRowId(repoId))
      .flatMap((value) => {
        const row = requireRow(value);
        const testFileSymbolId = optionalString(row, 'test_file_symbol_id');
        return testFileSymbolId === null
          ? []
          : [
              {
                sourceFileId: requireString(row, 'source_file_id'),
                targetSymbolId: requireString(row, 'target_symbol_id'),
                testFileSymbolId,
              },
            ];
      });
  }

  public updateEdgeResolution(
    edgeId: string,
    update: {
      targetSymbolId: string;
      confidenceTier: CodeGraphConfidenceTier;
      confidenceScore: number;
      resolverId: string;
      evidence: Record<string, unknown>;
    },
  ): void {
    this.prepareHot('updateResolution').run(
      update.targetSymbolId,
      update.confidenceTier,
      update.confidenceScore,
      update.resolverId,
      JSON.stringify(update.evidence),
      edgeId,
    );
  }

  public updateEdgeEvidence(
    edgeId: string,
    evidence: Record<string, unknown>,
  ): void {
    this.prepareHot('updateEvidence').run(JSON.stringify(evidence), edgeId);
  }

  public getFileByPath(
    repoId: string,
    relativePath: string,
  ): CodeGraphFileRecord | null {
    const row = this.db
      .prepare(
        `${FILE_SELECT} WHERE f.repository_id = ? AND f.relative_path = ?`,
      )
      .get(repositoryRowId(repoId), relativePath);
    return row === undefined ? null : fileFromRow(row);
  }

  public getFileById(fileId: string): CodeGraphFileRecord | null {
    const row = this.prepareHot('fileById').get(fileId);
    return row === undefined ? null : fileFromRow(row);
  }

  public replaceDerivedForRepo(
    repoId: string,
    communities: readonly CodeGraphCommunityRecord[],
    communityMemberships: readonly CodeGraphCommunityMembershipRecord[],
    flows: readonly CodeGraphFlowRecord[],
    flowMemberships: readonly CodeGraphFlowMembershipRecord[],
  ): void {
    withImmediateTransaction(this.db, () => {
      const repositoryRow = repositoryRowId(repoId);

      this.db
        .prepare(
          'DELETE FROM community_memberships WHERE community_id IN (SELECT id FROM communities WHERE repository_id = ?)',
        )
        .run(repositoryRow);
      this.db
        .prepare('DELETE FROM communities WHERE repository_id = ?')
        .run(repositoryRow);
      this.db
        .prepare(
          'DELETE FROM flow_memberships WHERE flow_id IN (SELECT id FROM flows WHERE repository_id = ?)',
        )
        .run(repositoryRow);
      this.db
        .prepare('DELETE FROM flows WHERE repository_id = ?')
        .run(repositoryRow);

      const insertCommunity = this.db.prepare(
        `INSERT OR REPLACE INTO communities (${COMMUNITY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const community of communities) {
        insertCommunity.run(
          community.id,
          repositoryRow,
          community.label,
          community.cohesion,
          community.size,
          community.fingerprint,
          JSON.stringify(community.extra),
        );
      }

      const insertCommunityMembership = this.db.prepare(
        'INSERT OR REPLACE INTO community_memberships (community_id, symbol_id) VALUES (?, ?)',
      );
      for (const membership of communityMemberships) {
        insertCommunityMembership.run(
          membership.communityId,
          membership.symbolId,
        );
      }

      const insertFlow = this.db.prepare(
        `INSERT OR REPLACE INTO flows (${FLOW_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const flow of flows) {
        insertFlow.run(
          flow.id,
          repositoryRow,
          flow.entrySymbolId,
          flow.name,
          flow.criticality,
          flow.symbolCount,
          flow.fileSpread,
          flow.maxDepth,
          JSON.stringify(flow.extra),
        );
      }

      const insertFlowMembership = this.db.prepare(
        'INSERT OR REPLACE INTO flow_memberships (flow_id, symbol_id, depth) VALUES (?, ?, ?)',
      );
      for (const membership of flowMemberships) {
        insertFlowMembership.run(
          membership.flowId,
          membership.symbolId,
          membership.depth,
        );
      }
    });
  }

  public listCommunities(
    repoId?: string,
    limit = 100,
  ): CodeGraphCommunityRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (repoId !== undefined) {
      clauses.push('r.repo_id = ?');
      params.push(repoId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(boundedListLimit(limit));
    return this.db
      .prepare(
        `${COMMUNITY_SELECT} ${where} ORDER BY c.size DESC, c.id LIMIT ?`,
      )
      .all(...params)
      .map(communityFromRow);
  }

  public listCommunityMemberships(
    repoId: string,
  ): CodeGraphCommunityMembershipRecord[] {
    return this.db
      .prepare(
        `SELECT m.community_id, m.symbol_id
         FROM community_memberships m
         JOIN communities c ON c.id = m.community_id
         JOIN repositories r ON r.id = c.repository_id
         WHERE r.repo_id = ?
         ORDER BY m.community_id, m.symbol_id`,
      )
      .all(repoId)
      .map((value) => {
        const row = requireRow(value);
        return {
          communityId: requireString(row, 'community_id'),
          symbolId: requireString(row, 'symbol_id'),
        };
      });
  }

  public getCommunityForSymbol(
    symbolId: string,
  ): CodeGraphCommunityRecord | null {
    const row = this.db
      .prepare(
        `SELECT c.id, r.repo_id AS repository_id, c.label, c.cohesion, c.size, c.fingerprint, c.extra_json
         FROM community_memberships m
         JOIN communities c ON c.id = m.community_id
         JOIN repositories r ON r.id = c.repository_id
         WHERE m.symbol_id = ?
         ORDER BY c.id
         LIMIT 1`,
      )
      .get(symbolId);
    return row === undefined ? null : communityFromRow(row);
  }

  public listFlows(repoId?: string, limit = 100): CodeGraphFlowRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (repoId !== undefined) {
      clauses.push('r.repo_id = ?');
      params.push(repoId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(boundedListLimit(limit));
    return this.db
      .prepare(
        `${FLOW_SELECT} ${where} ORDER BY f.criticality DESC, f.id LIMIT ?`,
      )
      .all(...params)
      .map(flowFromRow);
  }

  public listFlowsForSymbol(
    symbolId: string,
    limit = 10,
  ): CodeGraphFlowRecord[] {
    return this.db
      .prepare(
        `SELECT f.id, r.repo_id AS repository_id, f.entry_symbol_id, f.name, f.criticality, f.symbol_count, f.file_spread, f.max_depth, f.extra_json
         FROM flow_memberships m
         JOIN flows f ON f.id = m.flow_id
         JOIN repositories r ON r.id = f.repository_id
         WHERE m.symbol_id = ?
         ORDER BY f.criticality DESC, f.id
         LIMIT ?`,
      )
      .all(symbolId, boundedListLimit(limit))
      .map(flowFromRow);
  }

  public countCrossCommunityCallers(symbolId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(DISTINCT e.source_symbol_id) AS n
         FROM edges e
         JOIN community_memberships target_m ON target_m.symbol_id = e.target_symbol_id
         JOIN community_memberships source_m ON source_m.symbol_id = e.source_symbol_id
         WHERE e.kind = 'CALLS' AND e.target_symbol_id = ? AND source_m.community_id != target_m.community_id`,
      )
      .get(symbolId);
    return requireNumber(requireRow(row), 'n');
  }

  public listTopDegreeSymbols(
    repoId?: string,
    limit = 20,
  ): CodeGraphSymbolDegreeSummary[] {
    const params: Array<string | number> = [];
    let repositoryClause = '';
    if (repoId !== undefined) {
      const repositoryRow = repositoryRowId(repoId);
      repositoryClause = ' AND e.repository_id = ?';
      params.push(repositoryRow, repositoryRow);
    }
    params.push(boundedListLimit(limit));
    return this.db
      .prepare(
        `SELECT qualified_name, kind, relative_path, degree
         FROM (
           SELECT s.id AS id, s.qualified_name AS qualified_name, s.kind AS kind,
             f.relative_path AS relative_path,
             (SELECT COUNT(*) FROM edges e INDEXED BY idx_edges_source_symbol
               WHERE e.source_symbol_id = s.id${repositoryClause})
             + (SELECT COUNT(*) FROM edges e INDEXED BY idx_edges_target_symbol
               WHERE e.target_symbol_id = s.id${repositoryClause}) AS degree
           FROM symbols s
           JOIN files f ON f.id = s.file_id
           LIMIT -1
         )
         WHERE degree > 0
         ORDER BY degree DESC, qualified_name, id
         LIMIT ?`,
      )
      .all(...params)
      .map((value) => {
        const row = requireRow(value);
        return {
          qualifiedName: requireString(row, 'qualified_name'),
          kind: narrowEnum(
            requireString(row, 'kind'),
            CODE_GRAPH_SYMBOL_KINDS,
            'symbol kind',
          ),
          filePath: requireString(row, 'relative_path'),
          degree: requireNumber(row, 'degree'),
        };
      });
  }

  public getDerivedFreshness(): {
    lastBuildAt: number | null;
    derivedAt: number | null;
  } {
    const read = (key: string): number | null => {
      const raw = getMetadataValue(this.db, key);
      if (raw === null) return null;
      const value = Number(raw);
      return Number.isFinite(value) ? value : null;
    };
    return {
      lastBuildAt: read('last_build_at'),
      derivedAt: read('derived_at'),
    };
  }

  public getDerivedStats(repoId?: string): CodeGraphDerivedStats {
    const where = repoId !== undefined ? 'WHERE repository_id = ?' : '';
    const params: string[] =
      repoId !== undefined ? [repositoryRowId(repoId)] : [];
    const communityCount = requireNumber(
      requireRow(
        this.db
          .prepare(`SELECT COUNT(*) AS n FROM communities ${where}`)
          .get(...params),
      ),
      'n',
    );
    const flowCount = requireNumber(
      requireRow(
        this.db
          .prepare(`SELECT COUNT(*) AS n FROM flows ${where}`)
          .get(...params),
      ),
      'n',
    );
    return { communityCount, flowCount };
  }
}
