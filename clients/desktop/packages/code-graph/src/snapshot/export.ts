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

/**
 * Thrown by {@link exportCodeGraphSnapshotToFile} when the destination file
 * already exists and the new snapshot's symbol count is less than half the
 * existing snapshot's — a "refuse-to-shrink" guard against accidentally
 * overwriting a good committed snapshot with one built from a half-broken or
 * partially-scoped graph. Pass `force: true` to override.
 */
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

// Duck-typed rather than `instanceof Error` — under Jest's per-test-file VM
// context, an error thrown by a native Node API (fs/promises here) can carry
// a DIFFERENT realm's `Error` prototype than the one this module's `Error`
// global resolves to, so `instanceof Error` unreliably returns `false` for a
// perfectly real `NodeJS.ErrnoException` in tests even though it is one.
function isNodeErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error;
}

/**
 * Reads the bundled code-graph resources manifest's `grammars` array. Shared
 * by export (records what produced the snapshot) and import
 * (`snapshot/import.ts`'s grammar-mismatch warnings compare against this SAME
 * local manifest).
 */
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

// Translates an operational-database symbol id (a hash of repoId+qualifiedName
// — see ids.ts) back to its portable qualifiedName using a map built from
// THIS SAME export's own symbol listing, so the snapshot never has to ship
// internal hash ids. Only `null` is a legitimate "no symbol" value; an edge
// carrying a non-null id this repo's own symbol listing cannot explain would
// mean the graph itself is inconsistent, so this throws rather than silently
// downgrading to `null` (which already has the distinct, real meaning
// "no bound symbol").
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

// Content-based comparator, NOT the operational database's internal `id`
// ordering: `store.listEdges` happens to return rows `ORDER BY e.id`, but an
// edge's id is a hash that depends on the (sourceId, target) convention the
// ORIGINAL extractor used for that edge kind (see extract/*.ts) — an edge
// reconstructed by `snapshot/import.ts` re-hashes with one generic formula
// instead of replicating every kind's exact original convention (documented
// there), so relying on id-order would make "export -> import -> export"
// silently reorder edges even though nothing about the graph's CONTENT
// changed. Sorting on the edge's own portable fields keeps ordering stable
// across that round trip.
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

/**
 * Builds the deterministic snapshot envelope + its serialized JSON for ONE
 * repository, with no filesystem side effects beyond reading the LOCAL
 * bundled grammar manifest (never the destination snapshot file — see
 * {@link exportCodeGraphSnapshotToFile} for the file-writing/refuse-to-shrink
 * wrapper). Kept side-effect-free on the destination so tests can assert
 * determinism (same inputs + `generatedAt` -> byte-identical `json`) without
 * touching disk beyond the read-only manifest lookup.
 *
 * Stable ordering: `store.listFiles`/`listSymbols` already return rows
 * ordered by `relative_path`/`qualified_name` respectively, so those two
 * arrays need no additional sort. Edges are explicitly re-sorted by
 * {@link compareSnapshotEdges} on their own portable content rather than
 * trusting `store.listEdges`'s `ORDER BY id` — see that comparator's doc
 * comment for why an id-based order is not stable across import/re-export.
 *
 * Derived analyses (schema v2's `communities`/`community_memberships`/
 * `flows`/`flow_memberships` tables — see store/migrations.ts) are
 * DELIBERATELY EXCLUDED from this envelope, on both sides of the snapshot
 * contract: this function only ever reads `listFiles`/`listSymbols`/
 * `listEdges`, never `CodeGraphStore`'s derived-analysis accessors, and
 * `CodeGraphSnapshotEnvelope` (types/code-graph-tools.ts) has no
 * communities/flows fields for `snapshot/import.ts` to populate either.
 * Community/flow data is repo-local computed analysis, not portable graph
 * fact data, and it never participates in the refuse-to-shrink guard below
 * (`exportCodeGraphSnapshotToFile`), which only ever compares
 * `symbols.length`.
 */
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

/**
 * A snapshot's file text: 2-space indent + trailing newline, per the
 * source-controlled-snapshot contract
 * (docs/planning/2026-07-07-code-graph-asts/README.md) — a trailing newline
 * keeps the committed file POSIX-text-file-clean.
 */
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
    return null; // Not valid JSON — nothing sensible to compare against.
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.symbols)) {
    return null;
  }
  return parsed.symbols.length;
}

/**
 * Writes a serialized snapshot to `outPath`, enforcing the refuse-to-shrink
 * guard first: if a snapshot already exists at `outPath` with N symbols and
 * the new snapshot has fewer than N/2, this throws
 * {@link CodeGraphSnapshotShrinkError} unless `force: true` is passed. A
 * destination that does not exist yet, or is not a valid snapshot, is never
 * protected (nothing to refuse-to-shrink FROM).
 */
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

/**
 * Builds a snapshot (via {@link buildCodeGraphSnapshot}) and writes it to
 * `outPath` through {@link writeCodeGraphSnapshotFile}.
 */
export async function exportCodeGraphSnapshotToFile(input: {
  store: CodeGraphStore;
  repoId: string;
  generatedAt: string;
  outPath: string;
  force?: boolean;
}): Promise<{ envelope: CodeGraphSnapshotEnvelope; json: string }> {
  const built = await buildCodeGraphSnapshot(input);
  await writeCodeGraphSnapshotFile({
    json: built.json,
    symbolCount: built.envelope.symbols.length,
    outPath: input.outPath,
    ...(input.force === undefined ? {} : { force: input.force }),
  });
  return built;
}

/** About how much text the streamed export hands its sink at once. */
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
  /** Hands the buffered text to the writer once it holds a chunk's worth. */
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

// One top-level array of the envelope, written element by element so its
// text matches what `JSON.stringify(envelope, null, 2)` gives that array.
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

// Distinct paths that `localeCompare` calls equal (one with a soft hyphen or
// another ignorable character, say) tie on `compareSnapshotEdges`' first key,
// so their edges interleave by the later keys and then by id; each such group
// of source files is read together, in id order, for that reason.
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
  for (let after: string | null = null; ; ) {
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
  for (let after: string | null = null; ; ) {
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

/**
 * Writes the text `serializeCodeGraphSnapshot` gives for
 * `buildCodeGraphSnapshot`'s envelope, byte for byte, without holding the
 * whole document or every row: files and symbols are read in pages and edges
 * one source-file group at a time. The text reaches `write` in chunks of
 * about `chunkChars`, each awaited before the next is built. One read
 * transaction covers every read, so the text is one state of the graph while
 * a writer on another connection commits; nothing else may use this
 * connection until the returned promise settles.
 */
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
  // Inside a caller's write transaction the reads already see one state.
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
      } catch {
        // The read transaction may already be gone; keep the original error.
      }
    }
    throw error;
  }
}

// `readPreviousSnapshotSymbolCount`'s answer, counted while streaming the old
// file (every array is parsed, as `JSON.parse` of the whole file would), so a
// snapshot larger than any string can hold is still compared.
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
    return null; // Not valid JSON: nothing sensible to compare against.
  }
  if (!isRecord(shape.skeleton) || !Array.isArray(shape.skeleton.symbols)) {
    return null;
  }
  return count;
}

/**
 * `exportCodeGraphSnapshotToFile` for a graph of any size: streams the text
 * (see {@link writeCodeGraphSnapshotStream}) into a temporary file beside
 * `outPath`, applies the same refuse-to-shrink guard, then renames it into
 * place, so a refused or failed export leaves `outPath` as it was.
 */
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
