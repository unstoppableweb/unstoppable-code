import { findRelationshipPath } from './relationship-path';
import {
  codeGraphDerivedState,
  type CodeGraphPathRequest,
  type CodeGraphPathResult,
} from '../types/code-graph-tools';
import type {
  CodeGraphCommunityRecord,
  CodeGraphFlowRecord,
  CodeGraphSearchResult,
} from '../types/code-graph';
import { canonicalQualifiedName, canonicalRelativePath } from '../ids';
import {
  optionalNumber,
  optionalString,
  requireNumber,
  requireRow,
  requireString,
  type CodeGraphDatabase,
} from '../store/database';
import { searchSymbolFts } from '../store/fts';
import {
  CodeGraphStore,
  type CodeGraphDerivedStats,
  type CodeGraphSymbolDegreeSummary,
} from '../store/graph-store';

interface SymbolLocation {
  qualifiedName: string;
  kind: string;
  filePath: string;
  line: number | null;
}

function locationFromRow(value: unknown): SymbolLocation {
  const row = requireRow(value);
  return {
    qualifiedName: requireString(row, 'qualified_name'),
    kind: requireString(row, 'kind'),
    filePath: requireString(row, 'relative_path'),
    line: optionalNumber(row, 'line'),
  };
}

const IMPACT_EDGE_KINDS_SQL =
  "('CALLS', 'IMPORTS_FROM', 'REFERENCES', 'DOCUMENTS', 'IPC_INVOKES', 'USES_PIPELINE_ACTION')";

export interface CodeGraphImpactHit {
  qualifiedName: string;
  kind: string;
  filePath: string;
  depth: number;
}

function clampImpactDepth(maxDepth: number | undefined): number {
  return Math.max(1, Math.min(maxDepth ?? 2, 5));
}

function compareQualifiedName(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

export class CodeGraphQueryService {
  private readonly derivedStore: CodeGraphStore;

  public constructor(private readonly db: CodeGraphDatabase) {
    this.derivedStore = new CodeGraphStore(db);
  }

  public getRelationshipPath(input: CodeGraphPathRequest): CodeGraphPathResult {
    return findRelationshipPath(this.db, input);
  }

  private symbolIdFor(qualifiedName: string, repoId?: string): string | null {
    const row =
      repoId === undefined
        ? this.db
            .prepare('SELECT id FROM symbols WHERE qualified_name = ?')
            .get(qualifiedName)
        : this.db
            .prepare(
              `SELECT s.id FROM symbols s
               JOIN repositories r ON r.id = s.repository_id AND r.repo_id = ?
               WHERE s.qualified_name = ?`,
            )
            .get(repoId, qualifiedName);
    return row === undefined ? null : requireString(requireRow(row), 'id');
  }

  private fileIdFor(relativePath: string, repoId?: string): string | null {
    const row =
      repoId === undefined
        ? this.db
            .prepare('SELECT id FROM files WHERE relative_path = ?')
            .get(relativePath)
        : this.db
            .prepare(
              `SELECT f.id FROM files f
               JOIN repositories r ON r.id = f.repository_id AND r.repo_id = ?
               WHERE f.relative_path = ?`,
            )
            .get(repoId, relativePath);
    return row === undefined ? null : requireString(requireRow(row), 'id');
  }

  private fileSymbolIdForTarget(
    target: string,
    repoId?: string,
  ): string | null {
    if (!target.includes('::')) {
      return this.symbolIdFor(canonicalRelativePath(target), repoId);
    }
    const symbolId = this.symbolIdFor(canonicalQualifiedName(target), repoId);
    if (symbolId === null) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT f.relative_path FROM symbols s
         JOIN files f ON f.id = s.file_id
         WHERE s.id = ?`,
      )
      .get(symbolId);
    if (row === undefined) {
      return null;
    }
    const relativePath = requireString(requireRow(row), 'relative_path');
    return this.symbolIdFor(canonicalRelativePath(relativePath), repoId);
  }

  public getCallers(qualifiedName: string, repoId?: string): SymbolLocation[] {
    const id = this.symbolIdFor(canonicalQualifiedName(qualifiedName), repoId);
    if (id === null) {
      return [];
    }
    return this.db
      .prepare(
        `SELECT s.qualified_name, s.kind, f.relative_path, e.line
         FROM edges e
         JOIN symbols s ON s.id = e.source_symbol_id
         JOIN files f ON f.id = s.file_id
         WHERE e.kind = 'CALLS' AND e.target_symbol_id = ?
         ORDER BY s.qualified_name`,
      )
      .all(id)
      .map(locationFromRow);
  }

  public getCallees(qualifiedName: string, repoId?: string): SymbolLocation[] {
    const id = this.symbolIdFor(canonicalQualifiedName(qualifiedName), repoId);
    if (id === null) {
      return [];
    }
    return this.db
      .prepare(
        `SELECT s.qualified_name, s.kind, f.relative_path, e.line
         FROM edges e
         JOIN symbols s ON s.id = e.target_symbol_id
         JOIN files f ON f.id = s.file_id
         WHERE e.kind = 'CALLS' AND e.source_symbol_id = ? AND e.target_symbol_id IS NOT NULL
         ORDER BY s.qualified_name`,
      )
      .all(id)
      .map(locationFromRow);
  }

  public getImporters(relativePath: string, repoId?: string): string[] {
    const id = this.symbolIdFor(canonicalRelativePath(relativePath), repoId);
    if (id === null) {
      return [];
    }
    return this.db
      .prepare(
        `SELECT DISTINCT f.relative_path
         FROM edges e
         JOIN files f ON f.id = e.source_file_id
         WHERE e.kind = 'IMPORTS_FROM' AND e.target_symbol_id = ?
         ORDER BY f.relative_path`,
      )
      .all(id)
      .map((value) => requireString(requireRow(value), 'relative_path'));
  }

  public getImports(relativePath: string, repoId?: string): SymbolLocation[] {
    const fileId = this.fileIdFor(canonicalRelativePath(relativePath), repoId);
    if (fileId === null) {
      return [];
    }
    return this.db
      .prepare(
        `SELECT DISTINCT s.qualified_name, s.kind, f.relative_path, e.line
         FROM edges e
         JOIN symbols s ON s.id = e.target_symbol_id
         JOIN files f ON f.id = s.file_id
         WHERE e.kind = 'IMPORTS_FROM' AND e.source_file_id = ? AND e.target_symbol_id IS NOT NULL
         ORDER BY s.qualified_name`,
      )
      .all(fileId)
      .map(locationFromRow);
  }

  public getChildren(qualifiedName: string, repoId?: string): SymbolLocation[] {
    const id = this.symbolIdFor(canonicalQualifiedName(qualifiedName), repoId);
    if (id === null) {
      return [];
    }
    return this.db
      .prepare(
        `SELECT s.qualified_name, s.kind, f.relative_path, s.line_start AS line
         FROM symbols s
         JOIN files f ON f.id = s.file_id
         WHERE s.parent_symbol_id = ?
         ORDER BY s.byte_start`,
      )
      .all(id)
      .map(locationFromRow);
  }

  public getSymbolDetail(
    qualifiedName: string,
    repoId?: string,
  ): {
    qualifiedName: string;
    kind: string;
    filePath: string;
    lineStart: number;
    lineEnd: number;
    signature: string | null;
    exported: boolean;
  } | null {
    const id = this.symbolIdFor(canonicalQualifiedName(qualifiedName), repoId);
    if (id === null) {
      return null;
    }
    const row = requireRow(
      this.db
        .prepare(
          `SELECT s.qualified_name, s.kind, f.relative_path, s.line_start, s.line_end, s.signature, s.exported
           FROM symbols s
           JOIN files f ON f.id = s.file_id
           WHERE s.id = ?`,
        )
        .get(id),
    );
    return {
      qualifiedName: requireString(row, 'qualified_name'),
      kind: requireString(row, 'kind'),
      filePath: requireString(row, 'relative_path'),
      lineStart: requireNumber(row, 'line_start'),
      lineEnd: requireNumber(row, 'line_end'),
      signature: optionalString(row, 'signature'),
      exported: requireNumber(row, 'exported') === 1,
    };
  }

  public getTestsFor(qualifiedName: string, repoId?: string): string[] {
    const id = this.symbolIdFor(canonicalQualifiedName(qualifiedName), repoId);
    if (id === null) {
      return [];
    }
    return this.db
      .prepare(
        `SELECT DISTINCT s.qualified_name
         FROM edges e JOIN symbols s ON s.id = e.target_symbol_id
         WHERE e.kind = 'TESTED_BY' AND e.source_symbol_id = ?
         ORDER BY s.qualified_name`,
      )
      .all(id)
      .map((value) => requireString(requireRow(value), 'qualified_name'));
  }

  public getFileSummary(
    relativePath: string,
    repoId?: string,
  ): {
    file: string;
    symbols: Array<{ qualifiedName: string; kind: string; exported: boolean }>;
    imports: string[];
    importerCount: number;
  } | null {
    const canonicalPath = canonicalRelativePath(relativePath);
    const fileId = this.fileIdFor(canonicalPath, repoId);
    if (fileId === null) {
      return null;
    }
    const symbols = this.db
      .prepare(
        `SELECT qualified_name, kind, exported FROM symbols WHERE file_id = ? AND kind != 'file' ORDER BY byte_start`,
      )
      .all(fileId)
      .map((value) => {
        const row = requireRow(value);
        return {
          qualifiedName: requireString(row, 'qualified_name'),
          kind: requireString(row, 'kind'),
          exported: requireNumber(row, 'exported') === 1,
        };
      });
    const imports = this.db
      .prepare(
        `SELECT target_ref FROM edges WHERE kind = 'IMPORTS_FROM' AND source_file_id = ? AND target_ref IS NOT NULL ORDER BY line`,
      )
      .all(fileId)
      .map((value) => requireString(requireRow(value), 'target_ref'));
    return {
      file: canonicalPath,
      symbols,
      imports,
      importerCount: this.getImporters(canonicalPath, repoId).length,
    };
  }

  public search(
    text: string,
    limit = 20,
    repoId?: string,
  ): CodeGraphSearchResult[] {
    return searchSymbolFts(this.db, text, limit, repoId);
  }

  public getDocsFor(
    target: string,
    repoId?: string,
  ): Array<{ qualifiedName: string; filePath: string; line: number | null }> {
    const fileSymbolId = this.fileSymbolIdForTarget(target, repoId);
    if (fileSymbolId === null) {
      return [];
    }
    return this.db
      .prepare(
        `SELECT s.qualified_name, f.relative_path, e.line
         FROM edges e
         JOIN symbols s ON s.id = e.source_symbol_id
         JOIN files f ON f.id = s.file_id
         WHERE e.kind = 'DOCUMENTS' AND e.confidence_tier = 'RESOLVED' AND e.target_symbol_id = ?
         ORDER BY f.relative_path, e.line`,
      )
      .all(fileSymbolId)
      .map((value) => {
        const row = requireRow(value);
        return {
          qualifiedName: requireString(row, 'qualified_name'),
          filePath: requireString(row, 'relative_path'),
          line: optionalNumber(row, 'line'),
        };
      });
  }

  public getRationaleFor(
    qualifiedName: string,
    repoId?: string,
  ): Array<{
    qualifiedName: string;
    marker: string;
    text: string | null;
    filePath: string;
    line: number | null;
  }> {
    const id = this.symbolIdFor(canonicalQualifiedName(qualifiedName), repoId);
    if (id === null) {
      return [];
    }
    return this.db
      .prepare(
        `SELECT s.qualified_name, s.name, s.signature, f.relative_path, e.line
         FROM edges e
         JOIN symbols s ON s.id = e.source_symbol_id
         JOIN files f ON f.id = s.file_id
         WHERE e.kind = 'RATIONALE_FOR' AND e.target_symbol_id = ?
         ORDER BY e.line`,
      )
      .all(id)
      .map((value) => {
        const row = requireRow(value);
        return {
          qualifiedName: requireString(row, 'qualified_name'),
          marker: requireString(row, 'name'),
          text: optionalString(row, 'signature'),
          filePath: requireString(row, 'relative_path'),
          line: optionalNumber(row, 'line'),
        };
      });
  }

  public getScriptsForFile(
    relativePath: string,
    repoId?: string,
  ): Array<{ name: string; command: string | null }> {
    const fileSymbolId = this.symbolIdFor(
      canonicalRelativePath(relativePath),
      repoId,
    );
    if (fileSymbolId === null) {
      return [];
    }
    return this.db
      .prepare(
        `SELECT s.name, s.signature
         FROM edges e
         JOIN symbols s ON s.id = e.target_symbol_id
         WHERE e.kind = 'DECLARES_SCRIPT' AND e.source_symbol_id = ?
         ORDER BY s.name`,
      )
      .all(fileSymbolId)
      .map((value) => {
        const row = requireRow(value);
        return {
          name: requireString(row, 'name'),
          command: optionalString(row, 'signature'),
        };
      });
  }

  private ipcChannelSymbolIdsForKey(key: string, repoId?: string): string[] {
    const rows =
      repoId === undefined
        ? this.db
            .prepare(
              `SELECT id FROM symbols WHERE kind = 'ipc_channel' AND name = ? ORDER BY qualified_name`,
            )
            .all(key)
        : this.db
            .prepare(
              `SELECT s.id FROM symbols s
               JOIN repositories r ON r.id = s.repository_id AND r.repo_id = ?
               WHERE s.kind = 'ipc_channel' AND s.name = ?
               ORDER BY s.qualified_name`,
            )
            .all(repoId, key);
    return rows.map((value) => requireString(requireRow(value), 'id'));
  }

  private ipcChannelSymbolIdsForSignature(
    signature: string,
    repoId?: string,
  ): string[] {
    const rows =
      repoId === undefined
        ? this.db
            .prepare(
              `SELECT id FROM symbols WHERE kind = 'ipc_channel' AND signature = ? ORDER BY qualified_name`,
            )
            .all(signature)
        : this.db
            .prepare(
              `SELECT s.id FROM symbols s
               JOIN repositories r ON r.id = s.repository_id AND r.repo_id = ?
               WHERE s.kind = 'ipc_channel' AND s.signature = ?
               ORDER BY s.qualified_name`,
            )
            .all(repoId, signature);
    return rows.map((value) => requireString(requireRow(value), 'id'));
  }

  private countUnresolvedIpcEdgesForKey(
    key: string,
    repositoryRowId: string,
  ): number {
    const targetRef = `ipc:${key}`;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM edges
         WHERE kind IN ('IPC_HANDLES', 'IPC_INVOKES')
           AND repository_id = ?
           AND target_symbol_id IS NULL
           AND target_ref = ?`,
      )
      .get(repositoryRowId, targetRef);
    return requireNumber(requireRow(row), 'n');
  }

  public getIpcChannel(
    keyOrQualifiedName: string,
    repoId?: string,
  ): {
    channel: {
      qualifiedName: string;
      filePath: string;
      signature: string | null;
      line: number;
    } | null;
    handlers: SymbolLocation[];
    invokers: SymbolLocation[];
    ambiguousCount: number;
    ambiguousLookup?: 'key' | 'signature-value';
    unresolvedCallSiteCount: number;
  } {
    const empty = {
      channel: null,
      handlers: [],
      invokers: [],
      ambiguousCount: 0,
      unresolvedCallSiteCount: 0,
    };
    let channelId: string;
    if (keyOrQualifiedName.includes('::')) {
      const id = this.symbolIdFor(
        canonicalQualifiedName(keyOrQualifiedName),
        repoId,
      );
      if (id === null) {
        return empty;
      }
      channelId = id;
    } else {
      const keyCandidates = this.ipcChannelSymbolIdsForKey(
        keyOrQualifiedName,
        repoId,
      );
      if (keyCandidates.length > 1) {
        return {
          ...empty,
          ambiguousCount: keyCandidates.length,
          ambiguousLookup: 'key',
        };
      }
      if (keyCandidates.length === 1) {
        channelId = keyCandidates[0];
      } else {
        const signatureCandidates = this.ipcChannelSymbolIdsForSignature(
          keyOrQualifiedName,
          repoId,
        );
        if (signatureCandidates.length === 0) {
          return empty;
        }
        if (signatureCandidates.length > 1) {
          return {
            ...empty,
            ambiguousCount: signatureCandidates.length,
            ambiguousLookup: 'signature-value',
          };
        }
        channelId = signatureCandidates[0];
      }
    }

    const row = this.db
      .prepare(
        `SELECT s.qualified_name, s.name, s.repository_id, f.relative_path, s.signature, s.line_start
         FROM symbols s
         JOIN files f ON f.id = s.file_id
         WHERE s.id = ? AND s.kind = 'ipc_channel'`,
      )
      .get(channelId);
    if (row === undefined) {
      return empty;
    }
    const channelRow = requireRow(row);
    const channel = {
      qualifiedName: requireString(channelRow, 'qualified_name'),
      filePath: requireString(channelRow, 'relative_path'),
      signature: optionalString(channelRow, 'signature'),
      line: requireNumber(channelRow, 'line_start'),
    };
    const channelKey = requireString(channelRow, 'name');

    const handlers = this.db
      .prepare(
        `SELECT s.qualified_name, s.kind, f.relative_path, e.line
         FROM edges e
         JOIN symbols s ON s.id = e.source_symbol_id
         JOIN files f ON f.id = s.file_id
         WHERE e.kind = 'IPC_HANDLES' AND e.target_symbol_id = ?
         ORDER BY s.qualified_name`,
      )
      .all(channelId)
      .map(locationFromRow);

    const invokers = this.db
      .prepare(
        `SELECT s.qualified_name, s.kind, f.relative_path, e.line
         FROM edges e
         JOIN symbols s ON s.id = e.source_symbol_id
         JOIN files f ON f.id = s.file_id
         WHERE e.kind = 'IPC_INVOKES' AND e.target_symbol_id = ?
         ORDER BY s.qualified_name`,
      )
      .all(channelId)
      .map(locationFromRow);

    const unresolvedCallSiteCount = this.countUnresolvedIpcEdgesForKey(
      channelKey,
      requireString(channelRow, 'repository_id'),
    );

    return {
      channel,
      handlers,
      invokers,
      ambiguousCount: 0,
      unresolvedCallSiteCount,
    };
  }

  public getImpactRadius(
    qualifiedName: string,
    options?: { maxDepth?: number; maxNodes?: number },
    repoId?: string,
  ): CodeGraphImpactHit[] {
    const id = this.symbolIdFor(canonicalQualifiedName(qualifiedName), repoId);
    if (id === null) {
      return [];
    }
    const maxDepth = clampImpactDepth(options?.maxDepth);
    const maxNodes = Math.max(1, Math.min(options?.maxNodes ?? 200, 1000));
    const expandedAt = new Map<string, number>([[id, 0]]);
    for (const value of this.db
      .prepare('SELECT id FROM symbols WHERE parent_symbol_id = ?')
      .all(id)) {
      expandedAt.set(requireString(requireRow(value), 'id'), 0);
    }
    const reachedAt = new Map<string, number>();
    const dependents = this.db.prepare(
      `SELECT DISTINCT e.source_symbol_id AS id
       FROM edges e
       WHERE e.target_symbol_id IN (SELECT value FROM json_each(?))
         AND e.source_symbol_id IS NOT NULL
         AND e.kind IN ${IMPACT_EDGE_KINDS_SQL}`,
    );
    const reportedRowCount = this.db.prepare(
      `SELECT COUNT(*) AS n FROM (
         SELECT DISTINCT s.qualified_name, s.kind, f.relative_path, j.value
         FROM json_each(?) j
         JOIN symbols s ON s.id = j.key
         JOIN files f ON f.id = s.file_id
       )`,
    );
    let frontier = Array.from(expandedAt.keys());
    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth += 1) {
      const next: string[] = [];
      for (const value of dependents.all(JSON.stringify(frontier))) {
        const dependent = requireString(requireRow(value), 'id');
        if (!reachedAt.has(dependent)) reachedAt.set(dependent, depth + 1);
        if (!expandedAt.has(dependent)) {
          expandedAt.set(dependent, depth + 1);
          next.push(dependent);
        }
      }
      if (
        requireNumber(
          requireRow(
            reportedRowCount.get(JSON.stringify(Object.fromEntries(reachedAt))),
          ),
          'n',
        ) >= maxNodes
      ) {
        break;
      }
      frontier = next;
    }
    return this.db
      .prepare(
        `SELECT DISTINCT s.qualified_name, s.kind, f.relative_path, j.value AS depth
         FROM json_each(?) j
         JOIN symbols s ON s.id = j.key
         JOIN files f ON f.id = s.file_id
         ORDER BY depth, s.qualified_name, s.kind, f.relative_path
         LIMIT ?`,
      )
      .all(JSON.stringify(Object.fromEntries(reachedAt)), maxNodes)
      .map((value) => {
        const row = requireRow(value);
        return {
          qualifiedName: requireString(row, 'qualified_name'),
          kind: requireString(row, 'kind'),
          filePath: requireString(row, 'relative_path'),
          depth: requireNumber(row, 'depth'),
        };
      });
  }

  public getMultiSeedImpactRadius(
    seedQualifiedNames: readonly string[],
    options: { maxDepth?: number; maxNodes: number },
    repoId?: string,
  ): { impacted: CodeGraphImpactHit[]; truncated: boolean } {
    const maxDepth = clampImpactDepth(options.maxDepth);
    const maxNodes = options.maxNodes;
    const expanded = new Map<string, number>();
    let frontier = new Map<string, number>();
    const children = this.db.prepare(
      'SELECT id FROM symbols WHERE parent_symbol_id = ?',
    );
    seedQualifiedNames.forEach((seedQualifiedName, seed) => {
      const id = this.symbolIdFor(
        canonicalQualifiedName(seedQualifiedName),
        repoId,
      );
      if (id === null) {
        return;
      }
      const starts = [id];
      for (const value of children.all(id)) {
        starts.push(requireString(requireRow(value), 'id'));
      }
      for (const start of starts) {
        if (!expanded.has(start)) {
          expanded.set(start, 0);
          frontier.set(start, seed);
        }
      }
    });
    const reached = new Map<string, { depth: number; seed: number }>();
    const dependents = this.db.prepare(
      `SELECT e.source_symbol_id AS id, MIN(j.value) AS seed
       FROM json_each(?) j
       JOIN edges e ON e.target_symbol_id = j.key
       WHERE e.source_symbol_id IS NOT NULL
         AND e.kind IN ${IMPACT_EDGE_KINDS_SQL}
       GROUP BY e.source_symbol_id`,
    );
    const reportedNameCount = this.db.prepare(
      `SELECT COUNT(DISTINCT s.qualified_name) AS n
       FROM json_each(?) j
       JOIN symbols s ON s.id = j.key
       JOIN files f ON f.id = s.file_id`,
    );
    for (let depth = 0; depth < maxDepth && frontier.size > 0; depth += 1) {
      const next = new Map<string, number>();
      for (const value of dependents.all(
        JSON.stringify(Object.fromEntries(frontier)),
      )) {
        const row = requireRow(value);
        const dependent = requireString(row, 'id');
        const seed = requireNumber(row, 'seed');
        if (!reached.has(dependent)) {
          reached.set(dependent, { depth: depth + 1, seed });
        }
        if (!expanded.has(dependent)) {
          expanded.set(dependent, depth + 1);
          next.set(dependent, seed);
        }
      }
      if (
        requireNumber(
          requireRow(
            reportedNameCount.get(JSON.stringify(Object.fromEntries(reached))),
          ),
          'n',
        ) > maxNodes
      ) {
        break;
      }
      frontier = next;
    }
    const byQualifiedName = new Map<string, CodeGraphImpactHit>();
    for (const value of this.db
      .prepare(
        `SELECT s.qualified_name, s.kind, f.relative_path,
           json_extract(j.value, '$.depth') AS depth
         FROM json_each(?) j
         JOIN symbols s ON s.id = j.key
         JOIN files f ON f.id = s.file_id
         ORDER BY depth, json_extract(j.value, '$.seed'), s.kind, f.relative_path`,
      )
      .all(JSON.stringify(Object.fromEntries(reached)))) {
      const row = requireRow(value);
      const qualifiedName = requireString(row, 'qualified_name');
      if (!byQualifiedName.has(qualifiedName)) {
        byQualifiedName.set(qualifiedName, {
          qualifiedName,
          kind: requireString(row, 'kind'),
          filePath: requireString(row, 'relative_path'),
          depth: requireNumber(row, 'depth'),
        });
      }
    }
    const all = Array.from(byQualifiedName.values()).sort((a, b) =>
      a.depth !== b.depth
        ? a.depth - b.depth
        : compareQualifiedName(a.qualifiedName, b.qualifiedName),
    );
    return {
      impacted: all.slice(0, maxNodes),
      truncated: all.length > maxNodes,
    };
  }

  public listCommunities(
    repoId?: string,
    limit?: number,
  ): CodeGraphCommunityRecord[] {
    return this.derivedStore.listCommunities(repoId, limit);
  }

  public listFlows(repoId?: string, limit?: number): CodeGraphFlowRecord[] {
    return this.derivedStore.listFlows(repoId, limit);
  }

  public listFlowsForSymbol(
    qualifiedName: string,
    repoId?: string,
    limit?: number,
  ): CodeGraphFlowRecord[] {
    const id = this.symbolIdFor(canonicalQualifiedName(qualifiedName), repoId);
    if (id === null) {
      return [];
    }
    return this.derivedStore.listFlowsForSymbol(id, limit);
  }

  public listTopDegreeSymbols(
    repoId?: string,
    limit?: number,
  ): CodeGraphSymbolDegreeSummary[] {
    return this.derivedStore.listTopDegreeSymbols(repoId, limit);
  }

  public getCommunityForSymbol(
    qualifiedName: string,
    repoId?: string,
  ): CodeGraphCommunityRecord | null {
    const id = this.symbolIdFor(canonicalQualifiedName(qualifiedName), repoId);
    if (id === null) {
      return null;
    }
    return this.derivedStore.getCommunityForSymbol(id);
  }

  public countCrossCommunityCallers(
    qualifiedName: string,
    repoId?: string,
  ): number {
    const id = this.symbolIdFor(canonicalQualifiedName(qualifiedName), repoId);
    if (id === null) {
      return 0;
    }
    return this.derivedStore.countCrossCommunityCallers(id);
  }

  public getDerivedStats(repoId?: string): CodeGraphDerivedStats {
    const stats = this.derivedStore.getDerivedStats(repoId);
    return codeGraphDerivedState({
      ...this.derivedStore.getDerivedFreshness(),
      ...stats,
    }) === 'stale'
      ? { ...stats, stale: true }
      : stats;
  }
}
