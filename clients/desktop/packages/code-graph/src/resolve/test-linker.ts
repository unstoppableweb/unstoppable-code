import { edgeRowId } from '../ids';
import type {
  CodeGraphEdgeRecord,
  CodeGraphFileRecord,
  CodeGraphSymbolRecord,
} from '../types/code-graph';
import type { ResolutionProjectionStore } from './resolution-projection';
import {
  listEdgesForSourceFiles,
  resolutionDependencyKey,
  type ResolutionDependencyCapture,
  type ResolutionDependencyObservation,
} from './resolution-dependency-capture';

/** Storage timestamps are not inputs to test ownership or link resolution. */
function testFileDependency(
  file: CodeGraphFileRecord | null,
): Omit<CodeGraphFileRecord, 'updatedAt' | 'mtimeNs'> | null {
  if (file === null) return null;
  return {
    id: file.id,
    repositoryId: file.repositoryId,
    relativePath: file.relativePath,
    absolutePath: file.absolutePath,
    language: file.language,
    contentHash: file.contentHash,
    sizeBytes: file.sizeBytes,
    lineCount: file.lineCount,
    grammarId: file.grammarId,
    grammarAbi: file.grammarAbi,
    parseStatus: file.parseStatus,
    hasErrors: file.hasErrors,
  };
}

type TestCallTarget = ReturnType<
  ResolutionProjectionStore['listTestCallTargets']
>[number];

function appendTarget(
  groups: Map<string, TestCallTarget[]>,
  key: string,
  target: TestCallTarget,
): void {
  const group = groups.get(key);
  if (group === undefined) groups.set(key, [target]);
  else group.push(target);
}

/** Ids are hashes and never contain NUL. */
function sourceAndTargetKey(
  sourceFileId: string,
  targetSymbolId: string,
): string {
  return `${sourceFileId}\u0000${targetSymbolId}`;
}

interface ScopedRead<T> {
  value: T;
  observations: readonly ResolutionDependencyObservation[];
}

/**
 * Reads once per key inside a source scope; later scopes replay the
 * dependencies the first read recorded, as a fresh read would record them.
 */
function scopedRead<T>(
  capture: ResolutionDependencyCapture,
  cache: Map<string, ScopedRead<T>>,
  key: string,
  read: () => T,
): T {
  const cached = cache.get(key);
  if (cached !== undefined) {
    capture.replay(cached.observations);
    return cached.value;
  }
  const checkpoint = capture.checkpoint();
  const value = read();
  cache.set(key, {
    value,
    observations: capture.observationsSince(checkpoint),
  });
  return value;
}

export function linkTests(input: {
  store: ResolutionProjectionStore;
  repoId: string;
  capture?: ResolutionDependencyCapture;
  sourceFileIds?: readonly string[];
}): number {
  // This lookup MUST stay on the same reset/proposal overlay as every pass.
  // Inspect all rows honestly; only selected source owners are generated below.
  const allTargets = input.store.listTestCallTargets(input.repoId);
  const selectedSources =
    input.sourceFileIds === undefined ? null : new Set(input.sourceFileIds);
  const selectedTargets =
    selectedSources === null
      ? allTargets
      : allTargets.filter((target): boolean =>
          selectedSources.has(target.sourceFileId),
        );
  const capture = input.capture;
  if (capture !== undefined) {
    const calls = listEdgesForSourceFiles(
      input.store,
      { kind: 'CALLS', repoId: input.repoId },
      input.sourceFileIds,
    );
    const wantedTargetIds = new Set(
      calls.flatMap((edge): string[] =>
        edge.targetSymbolId === null ? [] : [edge.targetSymbolId],
      ),
    );
    const targetsById = new Map<string, CodeGraphSymbolRecord>();
    // Frozen port has no symbol-by-ID method. Localize exact target IDs from
    // immutable facts, not guesses from targetRef, old destinations or names.
    // Keep only requested targets, not a graph-wide symbol/edge map. These
    // setup reads are outside source scopes; later scoped reads capture each
    // actually used target-file membership. Inspect cost remains unqualified.
    if (wantedTargetIds.size > 0) {
      for (const file of input.store.listFiles(input.repoId)) {
        for (const symbol of input.store.listSymbolsForFile(file.id)) {
          if (wantedTargetIds.has(symbol.id)) {
            targetsById.set(symbol.id, symbol);
            wantedTargetIds.delete(symbol.id);
          }
        }
        if (wantedTargetIds.size === 0) break;
      }
    }
    // Groups of `allTargets` by source file and by (source file, target),
    // each in `allTargets` order: exactly what the per-edge filters return.
    const targetsBySource = new Map<string, TestCallTarget[]>();
    const targetsBySourceAndTarget = new Map<string, TestCallTarget[]>();
    for (const target of allTargets) {
      appendTarget(targetsBySource, target.sourceFileId, target);
      appendTarget(
        targetsBySourceAndTarget,
        sourceAndTargetKey(target.sourceFileId, target.targetSymbolId),
        target,
      );
    }
    // Facts do not change while this pass reads them, so each file is read
    // once; later scopes replay the dependencies the first read recorded.
    const symbolReads = new Map<
      string,
      ScopedRead<readonly CodeGraphSymbolRecord[]>
    >();
    const fileReads = new Map<string, ScopedRead<CodeGraphFileRecord | null>>();
    const symbolsForFile = (fileId: string): readonly CodeGraphSymbolRecord[] =>
      scopedRead(capture, symbolReads, fileId, () =>
        input.store.listSymbolsForFile(fileId),
      );
    const fileById = (fileId: string): CodeGraphFileRecord | null =>
      scopedRead(capture, fileReads, fileId, () =>
        input.store.getFileById(fileId),
      );
    const symbolsById = new Map<
      readonly CodeGraphSymbolRecord[],
      Map<string, CodeGraphSymbolRecord>
    >();
    const findSymbol = (
      symbols: readonly CodeGraphSymbolRecord[],
      symbolId: string | null,
    ): CodeGraphSymbolRecord | null => {
      if (symbolId === null) return null;
      let byId = symbolsById.get(symbols);
      if (byId === undefined) {
        byId = new Map();
        for (const symbol of symbols)
          if (!byId.has(symbol.id)) byId.set(symbol.id, symbol);
        symbolsById.set(symbols, byId);
      }
      return byId.get(symbolId) ?? null;
    };
    for (const edge of calls) {
      const endSource = capture.beginSource({
        sourceFileId: edge.sourceFileId,
        sourceEdgeId: edge.id,
      });
      try {
        capture.observeUnknown(
          resolutionDependencyKey.sourceLexical(edge.sourceFileId, edge.id),
          edge,
        );
        const source = findSymbol(
          symbolsForFile(edge.sourceFileId),
          edge.sourceSymbolId,
        );
        const target =
          edge.targetSymbolId === null
            ? null
            : (targetsById.get(edge.targetSymbolId) ?? null);
        if (target !== null) symbolsForFile(target.fileId);
        if (edge.sourceSymbolId !== null && source === null)
          capture.markIncompleteForCurrent(
            'test-source-symbol-not-localizable',
          );
        if (edge.targetSymbolId !== null && target === null)
          capture.markIncompleteForCurrent(
            'test-target-symbol-not-localizable',
          );
        capture.observeUnknown(
          resolutionDependencyKey.testCallCandidate(edge.sourceFileId, edge.id),
          {
            sourceSymbolId: edge.sourceSymbolId,
            sourceIsTest: source?.isTest ?? null,
            targetSymbolId: edge.targetSymbolId,
            targetIsTest: target?.isTest ?? null,
            sourcePath: fileById(edge.sourceFileId)?.relativePath ?? null,
            targetPath:
              target === null
                ? null
                : (fileById(target.fileId)?.relativePath ?? null),
            matchedTargets:
              edge.targetSymbolId === null
                ? []
                : (targetsBySourceAndTarget.get(
                    sourceAndTargetKey(edge.sourceFileId, edge.targetSymbolId),
                  ) ?? []),
          },
        );
      } finally {
        endSource();
      }
    }
    const sourceFileIds =
      input.sourceFileIds ??
      input.store.listFiles(input.repoId).map((file): string => file.id);
    for (const sourceFileId of sourceFileIds) {
      if (input.store.getFileById(sourceFileId) === null) continue;
      const endSource = capture.beginSource({
        sourceFileId,
        sourceEdgeId: '',
      });
      try {
        const symbols = symbolsForFile(sourceFileId);
        capture.observeUnknown(
          resolutionDependencyKey.testCallCandidate(
            sourceFileId,
            'tested-by-projection',
          ),
          {
            file: testFileDependency(fileById(sourceFileId)),
            fileSymbols: symbols.filter(
              (symbol): boolean => symbol.kind === 'file',
            ),
            testMembership: symbols.map(
              (symbol): { id: string; isTest: boolean } => ({
                id: symbol.id,
                isTest: symbol.isTest,
              }),
            ),
            targets: targetsBySource.get(sourceFileId) ?? [],
          },
        );
      } finally {
        endSource();
      }
    }
  }
  const testedBy: CodeGraphEdgeRecord[] = [];
  for (const edge of selectedTargets) {
    testedBy.push({
      id: edgeRowId({
        repoId: input.repoId,
        kind: 'TESTED_BY',
        sourceId: edge.targetSymbolId,
        target: edge.testFileSymbolId,
        line: null,
      }),
      repositoryId: input.repoId,
      kind: 'TESTED_BY',
      sourceSymbolId: edge.targetSymbolId,
      targetSymbolId: edge.testFileSymbolId,
      sourceFileId: edge.sourceFileId,
      targetRef: null,
      line: null,
      confidenceTier: 'INFERRED',
      confidenceScore: 0.8,
      resolverId: 'test-linker',
      evidence: {},
    });
  }
  input.store.insertEdges(testedBy);
  return testedBy.length;
}
