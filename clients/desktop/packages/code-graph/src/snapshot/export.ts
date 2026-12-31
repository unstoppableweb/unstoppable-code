import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
  CODE_GRAPH_SNAPSHOT_SCHEMA_VERSION,
  type CodeGraphSnapshotEdge,
  type CodeGraphSnapshotEnvelope,
  type CodeGraphSnapshotFile,
  type CodeGraphSnapshotGrammar,
  type CodeGraphSnapshotSymbol,
} from '../types/code-graph-tools';
import type {
  CodeGraphEdgeRecord,
  CodeGraphFileRecord,
} from '../types/code-graph';
import { getDefaultCodeGraphResourcesDir } from '../resources';
import { fileRowId, symbolRowId } from '../ids';
import { isRecord } from '../store/database';
import type {
  CodeGraphStore,
  CodeGraphSymbolSummary,
} from '../store/graph-store';
import {
  hasActiveCodeGraphWriteTransaction,
  type CodeGraphDatabase,
} from '../store/database';
import { randomUUID } from 'node:crypto';
import { scanSnapshotJsonFile, type SnapshotJsonShape } from './stream-json';

export class CodeGraphSnapshotShrinkError extends Error {
  public constructor(
    public readonly previousSymbolCount: number,
    public readonly nextSymbolCount: number,
    outPath: string,
  ) {
    super(
      `Refusing to overwrite ${outPath}: the new snapshot has ` +
        `${nextSymbolCount} symbol(s), down from ${previousSymbolCount} — ` +
        'more than a 50% shrink. Pass force: true to override.',
    );
    this.name = 'CodeGraphSnapshotShrinkError';
  }
}

function isNodeErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error;
}

export async function readBundledGrammarManifest(): Promise<
  CodeGraphSnapshotGrammar[]
> {
  const manifestPath = path.join(
    getDefaultCodeGraphResourcesDir(),
    'manifest.json',
  );
  const raw = await fs.readFile(manifestPath, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || !Array.isArray(parsed.grammars)) {
    throw new Error(
      `Malformed code-graph resources manifest at ${manifestPath}`,
    );
  }
  return parsed.grammars.map((entry): CodeGraphSnapshotGrammar => {
    if (
      !isRecord(entry) ||
      typeof entry.package !== 'string' ||
      typeof entry.version !== 'string'
    ) {
      throw new Error(
        'Malformed grammar entry in code-graph resources manifest',
      );
    }
    const grammar: CodeGraphSnapshotGrammar = {
      package: entry.package,
      version: entry.version,
    };
    if (typeof entry.grammar === 'string') {
      grammar.grammar = entry.grammar;
    }
    if (typeof entry.built === 'boolean') {
      grammar.built = entry.built;
    }
    return grammar;
  });
}

function toSnapshotFile(file: CodeGraphFileRecord): CodeGraphSnapshotFile {
  return {
    relativePath: file.relativePath,
    language: file.language,
    contentHash: file.contentHash,
    sizeBytes: file.sizeBytes,
    mtimeNs: file.mtimeNs,
    lineCount: file.lineCount,
    grammarId: file.grammarId,
    grammarAbi: file.grammarAbi,
    parseStatus: file.parseStatus,
    hasErrors: file.hasErrors,
  };
}

function toSnapshotSymbol(
  symbol: CodeGraphSymbolSummary,
): CodeGraphSnapshotSymbol {
  return {
    qualifiedName: symbol.qualifiedName,
    kind: symbol.kind,
    signature: symbol.signature,
    filePath: symbol.filePath,
  };
}

function resolveMappedSymbol(
  id: string | null,
  map: ReadonlyMap<string, string>,
  context: string,
): string | null {
  if (id === null) {
    return null;
  }
  const qualifiedName = map.get(id);
  if (qualifiedName === undefined) {
    throw new Error(
      `Snapshot export: ${context} references an unknown symbol id.`,
    );
  }
  return qualifiedName;
}

function compareSnapshotEdges(
  a: CodeGraphSnapshotEdge,
  b: CodeGraphSnapshotEdge,
): number {
  return (
    a.sourceFilePath.localeCompare(b.sourceFilePath) ||
    a.kind.localeCompare(b.kind) ||
    (a.line ?? -1) - (b.line ?? -1) ||
    (a.sourceQualifiedName ?? '').localeCompare(b.sourceQualifiedName ?? '') ||
    (a.targetQualifiedName ?? '').localeCompare(b.targetQualifiedName ?? '') ||
    (a.targetRef ?? '').localeCompare(b.targetRef ?? '') ||
    (typeof a.evidence.offset === 'number' ? a.evidence.offset : -1) -
      (typeof b.evidence.offset === 'number' ? b.evidence.offset : -1)
  );
}

function toSnapshotEdge(
  edge: CodeGraphEdgeRecord,
  maps: {
    fileIdToRelativePath: ReadonlyMap<string, string>;
    symbolIdToQualifiedName: ReadonlyMap<string, string>;
  },
): CodeGraphSnapshotEdge {
  const sourceFilePath = maps.fileIdToRelativePath.get(edge.sourceFileId);
  if (sourceFilePath === undefined) {
    throw new Error('Snapshot export: edge references an unknown source file.');
  }
  return {
    kind: edge.kind,
    sourceFilePath,
    sourceQualifiedName: resolveMappedSymbol(
      edge.sourceSymbolId,
      maps.symbolIdToQualifiedName,
      'edge source',
    ),
    targetQualifiedName: resolveMappedSymbol(
      edge.targetSymbolId,
      maps.symbolIdToQualifiedName,
      'edge target',
    ),
    targetRef: edge.targetRef,
    line: edge.line,
    confidenceTier: edge.confidenceTier,
    confidenceScore: edge.confidenceScore,
    resolverId: edge.resolverId,
    evidence: edge.evidence,
  };
}

export async function buildCodeGraphSnapshot(input: {
  store: CodeGraphStore;
  repoId: string;
  generatedAt: string;
}): Promise<{ envelope: CodeGraphSnapshotEnvelope; json: string }> {
  const repository = input.store
    .listRepositories()
    .find((candidate) => candidate.repoId === input.repoId);
  if (repository === undefined) {
    throw new Error(
      `No repository "${input.repoId}" found in this code graph.`,
    );
  }

  const files = input.store.listFiles(input.repoId);
  const symbols = input.store.listSymbols(input.repoId);
  const edges = input.store.listEdges({ repoId: input.repoId });

  const fileIdToRelativePath = new Map<string, string>();
  for (const file of files) {
    fileIdToRelativePath.set(
      fileRowId(input.repoId, file.relativePath),
      file.relativePath,
    );
  }
  const symbolIdToQualifiedName = new Map<string, string>();
  for (const symbol of symbols) {
    symbolIdToQualifiedName.set(
      symbolRowId(input.repoId, symbol.qualifiedName),
      symbol.qualifiedName,
    );
  }

  const envelope: CodeGraphSnapshotEnvelope = {
    schemaVersion: CODE_GRAPH_SNAPSHOT_SCHEMA_VERSION,
    generatedAt: input.generatedAt,
    repository: { repoId: repository.repoId, gitHead: repository.gitHead },
    grammars: await readBundledGrammarManifest(),
    files: files.map(toSnapshotFile),
    symbols: symbols.map(toSnapshotSymbol),
    edges: edges
      .map((edge) =>
        toSnapshotEdge(edge, { fileIdToRelativePath, symbolIdToQualifiedName }),
      )
      .sort(compareSnapshotEdges),
  };
  return { envelope, json: serializeCodeGraphSnapshot(envelope) };
}

export function serializeCodeGraphSnapshot(snapshot: unknown): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

async function readPreviousSnapshotSymbolCount(
  outPath: string,
): Promise<number | null> {
  let raw: string;
  try {
    raw = await fs.readFile(outPath, 'utf8');
  } catch (error) {
    if (isNodeErrnoException(error) && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.symbols)) {
    return null;
  }
  return parsed.symbols.length;
}

export async function writeCodeGraphSnapshotFile(input: {
  json: string;
  symbolCount: number;
  outPath: string;
  force?: boolean;
}): Promise<void> {
  const previousSymbolCount = await readPreviousSnapshotSymbolCount(
    input.outPath,
  );
  if (
    previousSymbolCount !== null &&
    previousSymbolCount > 0 &&
    !(input.force ?? false) &&
    input.symbolCount < previousSymbolCount * 0.5
  ) {
    throw new CodeGraphSnapshotShrinkError(
      previousSymbolCount,
      input.symbolCount,
      input.outPath,
    );
  }
  await fs.mkdir(path.dirname(input.outPath), { recursive: true });
  await fs.writeFile(input.outPath, input.json, 'utf8');
}

export const CODE_GRAPH_SNAPSHOT_STREAM_CHUNK_CHARS = 1024 * 1024;

const SNAPSHOT_STREAM_PAGE_ROWS = 2_000;
const SNAPSHOT_ELEMENT_INDENT = '    ';

export interface CodeGraphSnapshotStreamCounts {
  fileCount: number;
  symbolCount: number;
  edgeCount: number;
}

interface SnapshotTextSink {
  push(text: string): void;
  drain(): Promise<void>;
  flush(): Promise<void>;
}

function createSnapshotTextSink(
  write: (chunk: string) => Promise<void>,
  chunkChars: number,
): SnapshotTextSink {
  let parts: string[] = [];
  let size = 0;
  const flush = async (): Promise<void> => {
    if (size === 0) {
      return;
    }
    const chunk = parts.join('');
    parts = [];
    size = 0;
    await write(chunk);
  };
  return {
    push(text) {
      parts.push(text);
      size += text.length;
    },
    async drain() {
      if (size >= chunkChars) {
        await flush();
      }
    },
    flush,
  };
}

function openSnapshotArray(
  sink: SnapshotTextSink,
  key: 'files' | 'symbols' | 'edges',
): { add(element: unknown): void; close(): number } {
  let count = 0;
  sink.push(`,\n  ${JSON.stringify(key)}: [`);
  return {
    add(element) {
      const text = JSON.stringify(element, null, 2).replace(
        /\n/g,
        `\n${SNAPSHOT_ELEMENT_INDENT}`,
      );
      sink.push(
        `${count === 0 ? '\n' : ',\n'}${SNAPSHOT_ELEMENT_INDENT}${text}`,
      );
      count += 1;
    },
    close() {
      sink.push(count === 0 ? ']' : '\n  ]');
      return count;
    },
  };
}

function edgeSourceGroups(
  sourceFileIds: readonly string[],
  fileIdToRelativePath: ReadonlyMap<string, string>,
): string[][] {
  const sources = sourceFileIds.map((id) => {
    const relativePath = fileIdToRelativePath.get(id);
    if (relativePath === undefined) {
      throw new Error(
        'Snapshot export: edge references an unknown source file.',
      );
    }
    return { id, relativePath };
  });
  sources.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const groups: string[][] = [];
  let previous: string | null = null;
  for (const source of sources) {
    const group = groups[groups.length - 1];
    if (
      group !== undefined &&
      previous !== null &&
      previous.localeCompare(source.relativePath) === 0
    ) {
      group.push(source.id);
    } else {
      groups.push([source.id]);
    }
    previous = source.relativePath;
  }
  return groups;
}

async function writeSnapshotText(input: {
  store: CodeGraphStore;
  repoId: string;
  generatedAt: string;
  grammars: readonly CodeGraphSnapshotGrammar[];
  sink: SnapshotTextSink;
}): Promise<CodeGraphSnapshotStreamCounts> {
  const { store, repoId, sink } = input;
  const repository = store
    .listRepositories()
    .find((candidate) => candidate.repoId === repoId);
  if (repository === undefined) {
    throw new Error(`No repository "${repoId}" found in this code graph.`);
  }
  const head = JSON.stringify(
    {
      schemaVersion: CODE_GRAPH_SNAPSHOT_SCHEMA_VERSION,
      generatedAt: input.generatedAt,
      repository: { repoId: repository.repoId, gitHead: repository.gitHead },
      grammars: input.grammars,
    },
    null,
    2,
  );
  sink.push(head.slice(0, head.lastIndexOf('\n}')));
  await sink.drain();

  const fileIdToRelativePath = new Map<string, string>();
  const files = openSnapshotArray(sink, 'files');
  for (let after: string | null = null; ;) {
    const page = store.listFilesPage(repoId, after, SNAPSHOT_STREAM_PAGE_ROWS);
    for (const file of page) {
      fileIdToRelativePath.set(
        fileRowId(repoId, file.relativePath),
        file.relativePath,
      );
      files.add(toSnapshotFile(file));
      await sink.drain();
    }
    const last = page[page.length - 1];
    if (last === undefined || page.length < SNAPSHOT_STREAM_PAGE_ROWS) {
      break;
    }
    after = last.relativePath;
  }
  const fileCount = files.close();

  const symbolIdToQualifiedName = new Map<string, string>();
  const symbols = openSnapshotArray(sink, 'symbols');
  for (let after: string | null = null; ;) {
    const page = store.listSymbolsPage(
      repoId,
      after,
      SNAPSHOT_STREAM_PAGE_ROWS,
    );
    for (const symbol of page) {
      symbolIdToQualifiedName.set(
        symbolRowId(repoId, symbol.qualifiedName),
        symbol.qualifiedName,
      );
      symbols.add(toSnapshotSymbol(symbol));
      await sink.drain();
    }
    const last = page[page.length - 1];
    if (last === undefined || page.length < SNAPSHOT_STREAM_PAGE_ROWS) {
      break;
    }
    after = last.qualifiedName;
  }
  const symbolCount = symbols.close();

  const edges = openSnapshotArray(sink, 'edges');
  const maps = { fileIdToRelativePath, symbolIdToQualifiedName };
  for (const group of edgeSourceGroups(
    store.listEdgeSourceFileIds(repoId),
    fileIdToRelativePath,
  )) {
    const groupEdges = store
      .listEdgesForSourceFiles(repoId, group)
      .map((edge) => toSnapshotEdge(edge, maps))
      .sort(compareSnapshotEdges);
    for (const edge of groupEdges) {
      edges.add(edge);
      await sink.drain();
    }
  }
  const edgeCount = edges.close();

  sink.push('\n}\n');
  await sink.flush();
  return { fileCount, symbolCount, edgeCount };
}

export async function writeCodeGraphSnapshotStream(input: {
  store: CodeGraphStore;
  db: CodeGraphDatabase;
  repoId: string;
  generatedAt: string;
  grammars: readonly CodeGraphSnapshotGrammar[];
  write: (chunk: string) => Promise<void>;
  chunkChars?: number;
}): Promise<CodeGraphSnapshotStreamCounts> {
  const sink = createSnapshotTextSink(
    input.write,
    input.chunkChars ?? CODE_GRAPH_SNAPSHOT_STREAM_CHUNK_CHARS,
  );
  const ownsTransaction = !hasActiveCodeGraphWriteTransaction(input.db);
  if (ownsTransaction) {
    input.db.exec('BEGIN;');
  }
  try {
    const counts = await writeSnapshotText({ ...input, sink });
    if (ownsTransaction) {
      input.db.exec('COMMIT;');
    }
    return counts;
  } catch (error) {
    if (ownsTransaction) {
      try {
        input.db.exec('ROLLBACK;');
      } catch {}
    }
    throw error;
  }
}

async function readPreviousSnapshotSymbolCountStreamed(
  outPath: string,
): Promise<number | null> {
  let count = 0;
  let shape: SnapshotJsonShape;
  try {
    shape = await scanSnapshotJsonFile({
      path: outPath,
      arrays: ['files', 'symbols', 'edges'],
      onElement: (key) => {
        if (key === 'symbols') {
          count += 1;
        }
      },
    });
  } catch (error) {
    if (isNodeErrnoException(error)) {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    }
    return null;
  }
  if (!isRecord(shape.skeleton) || !Array.isArray(shape.skeleton.symbols)) {
    return null;
  }
  return count;
}

export async function exportCodeGraphSnapshotStreamToFile(input: {
  store: CodeGraphStore;
  db: CodeGraphDatabase;
  repoId: string;
  generatedAt: string;
  outPath: string;
  force?: boolean;
}): Promise<CodeGraphSnapshotStreamCounts> {
  const grammars = await readBundledGrammarManifest();
  const directory = path.dirname(input.outPath);
  const tempPath = path.join(
    directory,
    `.${path.basename(input.outPath)}.${randomUUID()}.tmp`,
  );
  let handle: fs.FileHandle | null = null;
  const openTemp = async (): Promise<fs.FileHandle> => {
    if (handle === null) {
      await fs.mkdir(directory, { recursive: true });
      handle = await fs.open(tempPath, 'wx');
    }
    return handle;
  };
  try {
    let counts: CodeGraphSnapshotStreamCounts;
    try {
      counts = await writeCodeGraphSnapshotStream({
        store: input.store,
        db: input.db,
        repoId: input.repoId,
        generatedAt: input.generatedAt,
        grammars,
        write: async (chunk) => {
          await (await openTemp()).writeFile(chunk, 'utf8');
        },
      });
    } finally {
      await closeTemp(handle);
    }
    const previousSymbolCount = await readPreviousSnapshotSymbolCountStreamed(
      input.outPath,
    );
    if (
      previousSymbolCount !== null &&
      previousSymbolCount > 0 &&
      !(input.force ?? false) &&
      counts.symbolCount < previousSymbolCount * 0.5
    ) {
      throw new CodeGraphSnapshotShrinkError(
        previousSymbolCount,
        counts.symbolCount,
        input.outPath,
      );
    }
    await fs.rename(tempPath, input.outPath);
    return counts;
  } catch (error) {
    await fs.rm(tempPath, { force: true });
    throw error;
  }
}

async function closeTemp(handle: fs.FileHandle | null): Promise<void> {
  if (handle !== null) {
    await handle.close();
  }
}
