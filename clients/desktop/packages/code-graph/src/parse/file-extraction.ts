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
  failed: boolean;
}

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

async function extractGrammarFile(
  runtime: CodeGraphParserRuntime,
  job: GrammarFileExtractionJob,
): Promise<FileExtractionResult> {
  const grammarDefinition = job.grammar.definition;
  const isCustomGrammar = job.grammar.origin === 'custom';
  const grammar = isCustomGrammar
    ? await runtime.getResolvedCustomGrammar(grammarDefinition)
    : await runtime.getGrammar(grammarDefinition.id);
  const isTestFile = isTestFilePath(job.relativePath);
  const fileId = fileRowId(job.repoId, job.relativePath);
  const fileSymbolId = symbolRowId(
    job.repoId,
    fileQualifiedName(job.relativePath),
  );
  const skipRationale = isRationaleExcludedPath(job.relativePath, isTestFile);
  let capturedImports: ExtractedImport[] = [];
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
