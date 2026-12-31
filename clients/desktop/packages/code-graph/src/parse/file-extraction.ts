import { fileQualifiedName, fileRowId, symbolRowId } from '../ids';
import type { CodeGraphEffectiveGrammar } from '../grammars/registry';
import type { CodeGraphParserRuntime } from '../parser/runtime';
import { extractFileFacts, isTestFilePath } from '../extract/tags-extractor';
import {
  extractImportsFromTree,
  importsToEdges,
  type ExtractedImport,
} from '../extract/imports';
import {
  extractRationale,
  isRationaleExcludedPath,
  type ExtractRationaleResult,
} from '../extract/rationale';
import {
  extractCanopyPatterns,
  type ExtractCanopyPatternsResult,
} from '../extract/canopy-patterns';
import { nonCodeExtractorForPath } from '../extract/extractor-registry';
import type {
  CodeGraphFileFacts,
  CodeGraphSymbolRecord,
} from '../types/code-graph';

/**
 * One file's extraction, after the engine read and hashed it and decided its
 * facts must be replaced. Plain data, so a job can cross a worker boundary.
 * Extraction is a pure function of the job: the same job yields the same
 * facts in any thread, apart from the `updatedAt` stamp.
 */
interface FileExtractionJobBase {
  repoId: string;
  relativePath: string;
  absolutePath: string;
  source: string;
  sizeBytes: number;
  mtimeNs: string;
  contentHash: string;
}

export interface GrammarFileExtractionJob extends FileExtractionJobBase {
  kind: 'grammar';
  grammar: CodeGraphEffectiveGrammar;
}

export interface NonCodeFileExtractionJob extends FileExtractionJobBase {
  kind: 'non-code';
  extractorId: string;
}

export type FileExtractionJob =
  | GrammarFileExtractionJob
  | NonCodeFileExtractionJob;

export interface FileExtractionResult {
  facts: CodeGraphFileFacts;
  /** Whether the file counts as a parse failure. */
  failed: boolean;
}

// Facts for a non-code file whose extractor threw. The file was already read
// and hashed, so `contentHash` is populated and `parseStatus` is 'failed'.
// Extraction failures never kill the build: the file is still recorded, just
// without any extracted facts beyond its own file symbol.
function buildFailedNonCodeFileFacts(
  job: NonCodeFileExtractionJob,
): CodeGraphFileFacts {
  const fileId = fileRowId(job.repoId, job.relativePath);
  const qualifiedName = fileQualifiedName(job.relativePath);
  const fileSymbol: CodeGraphSymbolRecord = {
    id: symbolRowId(job.repoId, qualifiedName),
    repositoryId: job.repoId,
    fileId,
    kind: 'file',
    name: job.relativePath.split('/').pop() ?? job.relativePath,
    qualifiedName,
    parentSymbolId: null,
    lineStart: 1,
    lineEnd: Math.max(1, job.source.split('\n').length),
    byteStart: 0,
    byteEnd: job.sizeBytes,
    signature: null,
    exported: false,
    isTest: isTestFilePath(job.relativePath),
    extra: {},
  };
  return {
    file: {
      id: fileId,
      repositoryId: job.repoId,
      relativePath: job.relativePath,
      absolutePath: job.absolutePath,
      language: job.extractorId,
      contentHash: job.contentHash,
      sizeBytes: job.sizeBytes,
      mtimeNs: job.mtimeNs,
      lineCount: null,
      grammarId: job.extractorId,
      grammarAbi: null,
      parseStatus: 'failed',
      hasErrors: true,
      updatedAt: Date.now(),
    },
    symbols: [fileSymbol],
    edges: [],
  };
}

// Custom grammars (`origin: 'custom'`) run ONLY the generic tags extraction:
// definitions and references. The onTree extras below (import, rationale and
// canopy-pattern extraction) walk TS/JS-shaped node kinds and are skipped for
// customs, matching the documented "definitions/references only" contract.
async function extractGrammarFile(
  runtime: CodeGraphParserRuntime,
  job: GrammarFileExtractionJob,
): Promise<FileExtractionResult> {
  const grammarDefinition = job.grammar.definition;
  const isCustomGrammar = job.grammar.origin === 'custom';
  // Custom grammars load by their definition's ABSOLUTE paths (never by id
  // against the built-in registry); the runtime's custom cache includes the
  // absolute asset paths and bytes, so this is a cache hit after validation
  // unless a fingerprint-triggering in-place asset change occurred.
  const grammar = isCustomGrammar
    ? await runtime.getResolvedCustomGrammar(grammarDefinition)
    : await runtime.getGrammar(grammarDefinition.id);
  const isTestFile = isTestFilePath(job.relativePath);
  // fileId/fileSymbolId are pure hashes of (repoId, relativePath) -- the
  // same values extractFileFacts computes internally for its own file
  // record/file symbol -- so they can be precomputed here.
  const fileId = fileRowId(job.repoId, job.relativePath);
  const fileSymbolId = symbolRowId(
    job.repoId,
    fileQualifiedName(job.relativePath),
  );
  const skipRationale = isRationaleExcludedPath(job.relativePath, isTestFile);
  let capturedImports: ExtractedImport[] = [];
  // Default empty shapes: exactly right when a pass is skipped or the parse
  // failed (onTree never runs). They are reassigned inside `onTree`, which
  // this function's control-flow analysis cannot see.
  let capturedRationale: ExtractRationaleResult = {
    symbols: [],
    edges: [],
    truncatedFacts: 0,
  };
  let capturedCanopyPatterns: ExtractCanopyPatternsResult = {
    symbols: [],
    edges: [],
    truncatedFacts: 0,
  };
  const facts = extractFileFacts({
    grammar,
    runtime,
    repoId: job.repoId,
    relativePath: job.relativePath,
    absolutePath: job.absolutePath,
    source: job.source,
    sizeBytes: job.sizeBytes,
    mtimeNs: job.mtimeNs,
    contentHash: job.contentHash,
    isTestFile,
    // One parse serves fact, import, rationale and canopy-pattern extraction.
    // Rationale binding needs both the tree AND the in-progress definitions,
    // which only exist together inside this callback (the tree is deleted
    // once withTree's scope closes).
    onTree: (tree, definitions) => {
      if (isCustomGrammar) return;
      capturedImports = extractImportsFromTree(tree);
      if (!skipRationale) {
        capturedRationale = extractRationale({
          tree,
          source: job.source,
          repoId: job.repoId,
          relativePath: job.relativePath,
          fileId,
          fileSymbolId,
          definitions,
        });
      }
      // Unlike rationale, canopy-pattern extraction has no test-file /
      // generated-dir skip: a test file that legitimately references an IPC
      // channel still produces a real invoker edge.
      capturedCanopyPatterns = extractCanopyPatterns({
        tree,
        source: job.source,
        repoId: job.repoId,
        relativePath: job.relativePath,
        fileId,
        fileSymbolId,
        definitions,
      });
    },
  });
  const fileSymbol = facts.symbols.find((symbol) => symbol.kind === 'file');
  const imports =
    facts.file.parseStatus === 'parsed' && fileSymbol !== undefined
      ? importsToEdges({
          repoId: job.repoId,
          relativePath: job.relativePath,
          fileSymbolId: fileSymbol.id,
          fileId: facts.file.id,
          imports: capturedImports,
        })
      : [];
  // Both passes can truncate on the same file, so their counts add up on the
  // file symbol's `extra` (the same object referenced from `facts.symbols`).
  const totalTruncatedFacts =
    capturedRationale.truncatedFacts + capturedCanopyPatterns.truncatedFacts;
  if (totalTruncatedFacts > 0 && fileSymbol !== undefined) {
    fileSymbol.extra = {
      ...fileSymbol.extra,
      truncatedFacts: totalTruncatedFacts,
    };
  }
  return {
    facts: {
      ...facts,
      symbols: [
        ...facts.symbols,
        ...capturedRationale.symbols,
        ...capturedCanopyPatterns.symbols,
      ],
      edges: [
        ...facts.edges,
        ...imports,
        ...capturedRationale.edges,
        ...capturedCanopyPatterns.edges,
      ],
    },
    failed: facts.file.parseStatus === 'failed',
  };
}

async function extractNonCodeFile(
  runtime: CodeGraphParserRuntime,
  job: NonCodeFileExtractionJob,
): Promise<FileExtractionResult> {
  const extractor = nonCodeExtractorForPath(job.relativePath);
  if (extractor === undefined || extractor.id !== job.extractorId) {
    throw new Error('Non-code extractor does not match the file path.');
  }
  try {
    return {
      facts: await extractor.extract({
        repoId: job.repoId,
        relativePath: job.relativePath,
        absolutePath: job.absolutePath,
        source: job.source,
        sizeBytes: job.sizeBytes,
        mtimeNs: job.mtimeNs,
        contentHash: job.contentHash,
        runtime,
      }),
      failed: false,
    };
  } catch {
    // A throwing extractor downgrades to a file-symbol-only `failed` record
    // instead of aborting the whole repository scan.
    return { facts: buildFailedNonCodeFileFacts(job), failed: true };
  }
}

export function extractFileJob(
  runtime: CodeGraphParserRuntime,
  job: FileExtractionJob,
): Promise<FileExtractionResult> {
  return job.kind === 'grammar'
    ? extractGrammarFile(runtime, job)
    : extractNonCodeFile(runtime, job);
}
