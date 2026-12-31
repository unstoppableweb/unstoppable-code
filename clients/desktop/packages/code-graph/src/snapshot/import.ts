import { SqliteResolutionDependencyWriter } from '../resolve/resolution-dependency-store';
import * as path from 'node:path';
import type {
  CodeGraphSnapshotEdge,
  CodeGraphSnapshotEnvelope,
  CodeGraphSnapshotFile,
  CodeGraphSnapshotGrammar,
  CodeGraphSnapshotSymbol,
} from '../types/code-graph-tools';
import type {
  CodeGraphEdgeRecord,
  CodeGraphFileRecord,
  CodeGraphSymbolRecord,
} from '../types/code-graph';
import { edgeRowId, fileRowId, symbolRowId } from '../ids';
import { isTestFilePath } from '../extract/tags-extractor';
import {
  deleteMetadataValue,
  isRecord,
  setMetadataValue,
  withImmediateTransaction,
  type CodeGraphDatabase,
} from '../store/database';
import { CODE_GRAPH_DERIVED_PENDING_KEY } from '../deferred-derived';
import { clearCodeGraphSummaryProjection } from '../summary-projection';
import { rebuildSymbolFts } from '../store/fts';
import type { CodeGraphStore } from '../store/graph-store';
import { readBundledGrammarManifest } from './export';
import { withImmediateTransactionAsync } from '../store/database';
import {
  scanSnapshotJsonFile,
  SnapshotFileChangedError,
  type SnapshotArrayKey,
  type SnapshotJsonShape,
} from './stream-json';

import {
  CodeGraphSnapshotVersionError,
  parseCodeGraphSnapshotEnvelope,
  parseSnapshotEdge,
  parseSnapshotFile,
  parseSnapshotSymbol,
} from './envelope';

export { CodeGraphSnapshotVersionError, parseCodeGraphSnapshotEnvelope };

function grammarLabel(grammar: CodeGraphSnapshotGrammar): string {
  return grammar.grammar === undefined
    ? grammar.package
    : `${grammar.package}/${grammar.grammar}`;
}

export async function checkSnapshotGrammarCompatibility(
  snapshotGrammars: readonly CodeGraphSnapshotGrammar[],
): Promise<string[]> {
  const localGrammars = await readBundledGrammarManifest();
  const warnings: string[] = [];
  for (const snapshotGrammar of snapshotGrammars) {
    const local = localGrammars.find(
      (candidate) =>
        candidate.package === snapshotGrammar.package &&
        candidate.grammar === snapshotGrammar.grammar,
    );
    if (local === undefined) {
      warnings.push(
        `Grammar "${grammarLabel(snapshotGrammar)}" from the snapshot is not present in this machine's bundled grammars.`,
      );
      continue;
    }
    if (local.version !== snapshotGrammar.version) {
      warnings.push(
        `Grammar "${grammarLabel(snapshotGrammar)}" version mismatch: snapshot has ${snapshotGrammar.version}, this machine has ${local.version}.`,
      );
    }
  }
  return warnings;
}

function nameFromQualifiedName(
  qualifiedName: string,
  filePath: string,
): string {
  const separatorIndex = qualifiedName.indexOf('::');
  if (separatorIndex === -1) {
    const segments = filePath.split('/');
    return segments[segments.length - 1] ?? filePath;
  }
  const memberPath = qualifiedName.slice(separatorIndex + 2);
  const segments = memberPath.split('.');
  return segments[segments.length - 1] ?? memberPath;
}

function toFileRecord(input: {
  file: CodeGraphSnapshotFile;
  repoId: string;
  rootPath: string;
}): CodeGraphFileRecord {
  return {
    id: fileRowId(input.repoId, input.file.relativePath),
    repositoryId: input.repoId,
    relativePath: input.file.relativePath,
    absolutePath: path.join(input.rootPath, input.file.relativePath),
    language: input.file.language,
    contentHash: input.file.contentHash,
    sizeBytes: input.file.sizeBytes,
    mtimeNs: input.file.mtimeNs,
    lineCount: input.file.lineCount,
    grammarId: input.file.grammarId,
    grammarAbi: input.file.grammarAbi,
    parseStatus: input.file.parseStatus,
    hasErrors: input.file.hasErrors,
    updatedAt: Date.now(),
  };
}

function toSymbolRecord(input: {
  symbol: CodeGraphSnapshotSymbol;
  repoId: string;
}): CodeGraphSymbolRecord {
  return {
    id: symbolRowId(input.repoId, input.symbol.qualifiedName),
    repositoryId: input.repoId,
    fileId: fileRowId(input.repoId, input.symbol.filePath),
    kind: input.symbol.kind,
    name: nameFromQualifiedName(
      input.symbol.qualifiedName,
      input.symbol.filePath,
    ),
    qualifiedName: input.symbol.qualifiedName,
    parentSymbolId: null,
    lineStart: 1,
    lineEnd: 1,
    byteStart: 0,
    byteEnd: 0,
    signature: input.symbol.signature,
    exported: false,
    isTest: isTestFilePath(input.symbol.filePath),
    extra: {},
  };
}

function toEdgeRecord(input: {
  edge: CodeGraphSnapshotEdge;
  repoId: string;
}): CodeGraphEdgeRecord {
  const sourceSymbolId =
    input.edge.sourceQualifiedName === null
      ? null
      : symbolRowId(input.repoId, input.edge.sourceQualifiedName);
  const targetSymbolId =
    input.edge.targetQualifiedName === null
      ? null
      : symbolRowId(input.repoId, input.edge.targetQualifiedName);
  const sourceFileId = fileRowId(input.repoId, input.edge.sourceFilePath);
  const offset = input.edge.evidence.offset;
  const discriminator =
    (input.edge.kind === 'CALLS' || input.edge.kind === 'REFERENCES') &&
    typeof offset === 'number' &&
    Number.isSafeInteger(offset) &&
    offset >= 0
      ? `${input.edge.targetRef ?? targetSymbolId ?? ''}@${offset}`
      : (targetSymbolId ?? input.edge.targetRef ?? '');
  return {
    id: edgeRowId({
      repoId: input.repoId,
      kind: input.edge.kind,
      sourceId: sourceSymbolId ?? sourceFileId,
      target: discriminator,
      line: input.edge.line,
    }),
    repositoryId: input.repoId,
    kind: input.edge.kind,
    sourceSymbolId,
    targetSymbolId,
    sourceFileId,
    targetRef: input.edge.targetRef,
    line: input.edge.line,
    confidenceTier: input.edge.confidenceTier,
    confidenceScore: input.edge.confidenceScore,
    resolverId: input.edge.resolverId,
    evidence: input.edge.evidence,
  };
}

function groupByFilePath<T>(
  items: readonly T[],
  filePathOf: (item: T) => string,
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const key = filePathOf(item);
    const bucket = grouped.get(key);
    if (bucket === undefined) {
      grouped.set(key, [item]);
    } else {
      bucket.push(item);
    }
  }
  return grouped;
}

export interface CodeGraphSnapshotImportResult {
  warnings: string[];
  filesImported: number;
  symbolsImported: number;
  edgesImported: number;
}

export const SNAPSHOT_IMPORT_MAX_COLLISION_WARNINGS = 20;

export async function applyCodeGraphSnapshot(input: {
  store: CodeGraphStore;
  db: CodeGraphDatabase;
  repoId: string;
  rootPath: string;
  envelope: CodeGraphSnapshotEnvelope;
}): Promise<CodeGraphSnapshotImportResult> {
  const warnings = await checkSnapshotGrammarCompatibility(
    input.envelope.grammars,
  );

  const symbolsByFile = groupByFilePath(
    input.envelope.symbols,
    (symbol) => symbol.filePath,
  );
  const edgesByFile = groupByFilePath(
    input.envelope.edges,
    (edge) => edge.sourceFilePath,
  );

  return withImmediateTransaction(input.db, () => {
    input.store.upsertRepository({
      repoId: input.repoId,
      rootPath: input.rootPath,
      gitHead: input.envelope.repository.gitHead,
    });

    const seenEdgeIds = new Set<string>();
    let edgesInserted = 0;
    let edgesDropped = 0;
    const collisionWarnings: string[] = [];

    for (const file of input.envelope.files) {
      const symbols = (symbolsByFile.get(file.relativePath) ?? []).map(
        (symbol) => toSymbolRecord({ symbol, repoId: input.repoId }),
      );
      const edges: CodeGraphEdgeRecord[] = [];
      for (const snapshotEdge of edgesByFile.get(file.relativePath) ?? []) {
        const record = toEdgeRecord({
          edge: snapshotEdge,
          repoId: input.repoId,
        });
        if (seenEdgeIds.has(record.id)) {
          edgesDropped += 1;
          if (
            collisionWarnings.length < SNAPSHOT_IMPORT_MAX_COLLISION_WARNINGS
          ) {
            collisionWarnings.push(
              `Dropped duplicate reconstructed edge in "${file.relativePath}": ` +
                `${snapshotEdge.kind}` +
                `${snapshotEdge.line === null ? '' : ` at line ${snapshotEdge.line}`}` +
                `${snapshotEdge.targetRef === null ? '' : ` (targetRef "${snapshotEdge.targetRef}")`}` +
                ' collides with an already-imported edge.',
            );
          }
          continue;
        }
        seenEdgeIds.add(record.id);
        edges.push(record);
      }
      edgesInserted += edges.length;
      input.store.replaceFileFacts({
        file: toFileRecord({
          file,
          repoId: input.repoId,
          rootPath: input.rootPath,
        }),
        symbols,
        edges,
      });
    }

    warnings.push(...collisionWarnings);
    if (edgesDropped > collisionWarnings.length) {
      warnings.push(
        `+${edgesDropped - collisionWarnings.length} more duplicate reconstructed edge(s) dropped.`,
      );
    }

    input.store.replaceDerivedForRepo(input.repoId, [], [], [], []);
    new SqliteResolutionDependencyWriter(input.db).clearRepository(
      input.repoId,
    );
    deleteMetadataValue(input.db, 'last_build_at');
    deleteMetadataValue(input.db, 'completed_build_at');
    deleteMetadataValue(input.db, 'derived_at');
    deleteMetadataValue(input.db, 'graph_diagnostics');
    deleteMetadataValue(input.db, CODE_GRAPH_DERIVED_PENDING_KEY);
    clearCodeGraphSummaryProjection(input.db);

    setMetadataValue(
      input.db,
      'imported_from_snapshot',
      new Date().toISOString(),
    );
    rebuildSymbolFts(input.db);

    return {
      warnings,
      filesImported: input.envelope.files.length,
      symbolsImported: input.envelope.symbols.length,
      edgesImported: edgesInserted,
    };
  });
}

const SNAPSHOT_IMPORT_BATCH_ROWS = 1_000;

interface SnapshotFileCounts {
  files: number;
  symbols: number;
  edges: number;
}

class SnapshotFileChecker {
  public readonly counts: SnapshotFileCounts = {
    files: 0,
    symbols: 0,
    edges: 0,
  };
  private readonly parseErrors = new Map<SnapshotArrayKey, unknown>();
  private readonly knownRelativePaths = new Map<string, number>();
  private duplicateFile: string | null = null;
  private readonly allQualifiedNames = new Set<string>();
  private seenQualifiedNames = new Set<string>();
  private symbolProblem: string | null = null;
  private edgeProblem: string | null = null;

  public parse(key: SnapshotArrayKey, index: number, value: unknown): void {
    this.counts[key] += 1;
    if (this.parseErrors.has(key)) {
      return;
    }
    try {
      if (key === 'files') {
        const { relativePath } = parseSnapshotFile(value, index);
        if (this.knownRelativePaths.has(relativePath)) {
          this.duplicateFile ??= relativePath;
        } else {
          this.knownRelativePaths.set(relativePath, index);
        }
      } else if (key === 'symbols') {
        this.allQualifiedNames.add(
          parseSnapshotSymbol(value, index).qualifiedName,
        );
      } else {
        parseSnapshotEdge(value, index);
      }
    } catch (error) {
      this.parseErrors.set(key, error);
    }
  }

  public restartReferences(): void {
    this.seenQualifiedNames = new Set<string>();
    this.symbolProblem = null;
    this.edgeProblem = null;
  }

  public checkReferences(
    key: SnapshotArrayKey,
    index: number,
    value: unknown,
  ): void {
    if (key === 'symbols' && this.symbolProblem === null) {
      const symbol = parseSnapshotSymbol(value, index);
      if (this.seenQualifiedNames.has(symbol.qualifiedName)) {
        this.symbolProblem = `Snapshot import: duplicate symbols entry for "${symbol.qualifiedName}".`;
      } else if (!this.knownRelativePaths.has(symbol.filePath)) {
        this.symbolProblem =
          `Snapshot import: symbol "${symbol.qualifiedName}" references a ` +
          `file not present in the snapshot's files list: "${symbol.filePath}".`;
      }
      this.seenQualifiedNames.add(symbol.qualifiedName);
    } else if (key === 'edges' && this.edgeProblem === null) {
      const edge = parseSnapshotEdge(value, index);
      if (!this.knownRelativePaths.has(edge.sourceFilePath)) {
        this.edgeProblem =
          `Snapshot import: an edge references a file not present in the ` +
          `snapshot's files list: "${edge.sourceFilePath}".`;
      } else if (
        edge.sourceQualifiedName !== null &&
        !this.allQualifiedNames.has(edge.sourceQualifiedName)
      ) {
        this.edgeProblem =
          `Snapshot import: an edge references a source symbol not present in ` +
          `the snapshot's symbols list: "${edge.sourceQualifiedName}".`;
      } else if (
        edge.targetQualifiedName !== null &&
        !this.allQualifiedNames.has(edge.targetQualifiedName)
      ) {
        this.edgeProblem =
          `Snapshot import: an edge references a target symbol not present in ` +
          `the snapshot's symbols list: "${edge.targetQualifiedName}".`;
      }
    }
  }

  public fileIndex(relativePath: string): number {
    return this.knownRelativePaths.get(relativePath) ?? -1;
  }

  public get parsed(): boolean {
    return this.parseErrors.size === 0;
  }

  public finish(skeleton: unknown): CodeGraphSnapshotEnvelope {
    parseCodeGraphSnapshotEnvelope(withEarlyFieldsOnly(skeleton));
    for (const key of ['files', 'symbols', 'edges'] as const) {
      if (this.parseErrors.has(key)) {
        throw this.parseErrors.get(key);
      }
    }
    if (this.duplicateFile !== null) {
      throw new Error(
        `Snapshot import: duplicate files entry for "${this.duplicateFile}".`,
      );
    }
    if (this.symbolProblem !== null) {
      throw new Error(this.symbolProblem);
    }
    if (this.edgeProblem !== null) {
      throw new Error(this.edgeProblem);
    }
    return parseCodeGraphSnapshotEnvelope(skeleton);
  }
}

function withEarlyFieldsOnly(skeleton: unknown): unknown {
  if (!isRecord(skeleton)) {
    return skeleton;
  }
  return {
    ...skeleton,
    generatedAt: '',
    repository: isRecord(skeleton.repository)
      ? { ...skeleton.repository, repoId: '', gitHead: null }
      : skeleton.repository,
  };
}

function requireSameFile(
  checked: SnapshotJsonShape,
  read: SnapshotJsonShape,
): void {
  if (read.digest !== checked.digest) {
    throw new SnapshotFileChangedError();
  }
}

function inCanonicalOrder(keyOrder: readonly string[]): boolean {
  const files = keyOrder.indexOf('files');
  const symbols = keyOrder.indexOf('symbols');
  const edges = keyOrder.indexOf('edges');
  return files < symbols && symbols < edges;
}

export async function importCodeGraphSnapshotStream(input: {
  store: CodeGraphStore;
  db: CodeGraphDatabase;
  repoId: string;
  rootPath: string;
  inPath: string;
}): Promise<CodeGraphSnapshotImportResult> {
  const checker = new SnapshotFileChecker();
  const shape = await scanSnapshotJsonFile({
    path: input.inPath,
    arrays: ['files', 'symbols', 'edges'],
    onElement: (key, index, value) => {
      checker.parse(key, index, value);
      if (checker.parsed) {
        checker.checkReferences(key, index, value);
      }
    },
  });
  const canonical = inCanonicalOrder(shape.keyOrder);
  if (!canonical && checker.parsed) {
    checker.restartReferences();
    for (const key of ['symbols', 'edges'] as const) {
      requireSameFile(
        shape,
        await scanSnapshotJsonFile({
          path: input.inPath,
          arrays: [key],
          onElement: (elementKey, index, value) =>
            checker.checkReferences(elementKey, index, value),
        }),
      );
    }
  }
  const head = checker.finish(shape.skeleton);
  const { counts } = checker;

  return withImmediateTransactionAsync(input.db, async () => {
    input.store.upsertRepository({
      repoId: input.repoId,
      rootPath: input.rootPath,
      gitHead: head.repository.gitHead,
    });
    input.db.exec(
      'CREATE TEMP TABLE IF NOT EXISTS snapshot_import_edge_claims (id TEXT PRIMARY KEY, file_index INTEGER NOT NULL, edge_index INTEGER NOT NULL) WITHOUT ROWID; DELETE FROM temp.snapshot_import_edge_claims;',
    );
    try {
      const claimEdgeId = input.db.prepare(
        `INSERT INTO temp.snapshot_import_edge_claims (id, file_index, edge_index) VALUES (?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET file_index = excluded.file_index, edge_index = excluded.edge_index
         WHERE excluded.file_index < file_index
           OR (excluded.file_index = file_index AND excluded.edge_index < edge_index)`,
      );
      const winsEdgeId = input.db.prepare(
        'SELECT 1 FROM temp.snapshot_import_edge_claims WHERE id = ? AND file_index = ? AND edge_index = ?',
      );
      requireSameFile(
        shape,
        await scanSnapshotJsonFile({
          path: input.inPath,
          arrays: ['edges'],
          onElement: (_key, index, value) => {
            const snapshotEdge = parseSnapshotEdge(value, index);
            claimEdgeId.run(
              toEdgeRecord({ edge: snapshotEdge, repoId: input.repoId }).id,
              checker.fileIndex(snapshotEdge.sourceFilePath),
              index,
            );
          },
        }),
      );
      let symbolBatch: CodeGraphSymbolRecord[] = [];
      let edgeBatch: CodeGraphEdgeRecord[] = [];
      let edgesInserted = 0;
      let edgesDropped = 0;
      const collisions: Array<{
        fileIndex: number;
        edgeIndex: number;
        message: string;
      }> = [];
      const flush = (): void => {
        input.store.insertSymbols(symbolBatch);
        input.store.insertEdges(edgeBatch);
        symbolBatch = [];
        edgeBatch = [];
      };
      const apply = (
        key: SnapshotArrayKey,
        index: number,
        value: unknown,
      ): void => {
        if (key === 'files') {
          input.store.replaceFileFacts({
            file: toFileRecord({
              file: parseSnapshotFile(value, index),
              repoId: input.repoId,
              rootPath: input.rootPath,
            }),
            symbols: [],
            edges: [],
          });
          return;
        }
        if (key === 'symbols') {
          symbolBatch.push(
            toSymbolRecord({
              symbol: parseSnapshotSymbol(value, index),
              repoId: input.repoId,
            }),
          );
        } else {
          const snapshotEdge = parseSnapshotEdge(value, index);
          const record = toEdgeRecord({
            edge: snapshotEdge,
            repoId: input.repoId,
          });
          const fileIndex = checker.fileIndex(snapshotEdge.sourceFilePath);
          if (winsEdgeId.get(record.id, fileIndex, index) === undefined) {
            edgesDropped += 1;
            collisions.push({
              fileIndex,
              edgeIndex: index,
              message:
                `Dropped duplicate reconstructed edge in "${snapshotEdge.sourceFilePath}": ` +
                `${snapshotEdge.kind}` +
                `${snapshotEdge.line === null ? '' : ` at line ${snapshotEdge.line}`}` +
                `${snapshotEdge.targetRef === null ? '' : ` (targetRef "${snapshotEdge.targetRef}")`}` +
                ' collides with an already-imported edge.',
            });
            collisions.sort(
              (a, b) => a.fileIndex - b.fileIndex || a.edgeIndex - b.edgeIndex,
            );
            collisions.length = Math.min(
              collisions.length,
              SNAPSHOT_IMPORT_MAX_COLLISION_WARNINGS,
            );
          } else {
            edgesInserted += 1;
            edgeBatch.push(record);
          }
        }
        if (
          symbolBatch.length + edgeBatch.length >=
          SNAPSHOT_IMPORT_BATCH_ROWS
        ) {
          flush();
        }
      };
      const passes: SnapshotArrayKey[][] = canonical
        ? [['files', 'symbols', 'edges']]
        : [['files'], ['symbols'], ['edges']];
      for (const arrays of passes) {
        const applied = await scanSnapshotJsonFile({
          path: input.inPath,
          arrays,
          onElement: apply,
        });
        requireSameFile(shape, applied);
        flush();
      }

      const tail = await applyCodeGraphSnapshot({
        store: input.store,
        db: input.db,
        repoId: input.repoId,
        rootPath: input.rootPath,
        envelope: { ...head, files: [], symbols: [], edges: [] },
      });
      const warnings = [
        ...tail.warnings,
        ...collisions.map((collision) => collision.message),
      ];
      if (edgesDropped > collisions.length) {
        warnings.push(
          `+${edgesDropped - collisions.length} more duplicate reconstructed edge(s) dropped.`,
        );
      }
      return {
        warnings,
        filesImported: counts.files,
        symbolsImported: counts.symbols,
        edgesImported: edgesInserted,
      };
    } finally {
      input.db.exec('DROP TABLE IF EXISTS temp.snapshot_import_edge_claims;');
    }
  });
}
