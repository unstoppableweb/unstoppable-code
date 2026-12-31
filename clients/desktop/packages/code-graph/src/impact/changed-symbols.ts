import type { CodeGraphSymbolRecord } from '../types/code-graph';
import { canonicalRelativePath } from '../ids';
import type { CodeGraphStore } from '../store/graph-store';
import type { ChangedFileRanges } from '../git/diff';

export interface ChangedSymbol {
  qualifiedName: string;
  kind: string;
  filePath: string;
  lineStart: number;
  lineEnd: number;
  changeKind: 'modified' | 'added-file' | 'deleted-file';
}

type LineRange = ChangedFileRanges['ranges'][number];

interface MappingContext {
  store: CodeGraphStore;
  repoId: string;
  changed: ChangedSymbol[];
  unmatchedFiles: Set<string>;
}

function overlaps(range: LineRange, symbol: CodeGraphSymbolRecord): boolean {
  return range.start <= symbol.lineEnd && range.end >= symbol.lineStart;
}

function toChangedSymbol(
  symbol: CodeGraphSymbolRecord,
  filePath: string,
  changeKind: ChangedSymbol['changeKind'],
): ChangedSymbol {
  return {
    qualifiedName: symbol.qualifiedName,
    kind: symbol.kind,
    filePath,
    lineStart: symbol.lineStart,
    lineEnd: symbol.lineEnd,
    changeKind,
  };
}

function mapOverlapping(
  symbols: readonly CodeGraphSymbolRecord[],
  ranges: readonly LineRange[],
  filePath: string,
): ChangedSymbol[] {
  const fileSymbol = symbols.find((symbol) => symbol.kind === 'file');
  const childSymbols = symbols.filter((symbol) => symbol.kind !== 'file');
  const matchedChildren = childSymbols.filter((symbol) =>
    ranges.some((range) => overlaps(range, symbol)),
  );
  if (matchedChildren.length > 0) {
    return matchedChildren.map((symbol) =>
      toChangedSymbol(symbol, filePath, 'modified'),
    );
  }
  return fileSymbol === undefined
    ? []
    : [toChangedSymbol(fileSymbol, filePath, 'modified')];
}

function mapWholeFile(
  symbols: readonly CodeGraphSymbolRecord[],
  filePath: string,
  changeKind: 'added-file' | 'deleted-file',
): ChangedSymbol[] {
  return symbols.map((symbol) => toChangedSymbol(symbol, filePath, changeKind));
}

function mapLookup(
  context: MappingContext,
  relativePath: string,
  onFound: (symbols: readonly CodeGraphSymbolRecord[]) => ChangedSymbol[],
): void {
  const file = context.store.getFileByPath(context.repoId, relativePath);
  if (file === null) {
    context.unmatchedFiles.add(relativePath);
    return;
  }
  context.changed.push(...onFound(context.store.listSymbolsForFile(file.id)));
}

function mapGoneFromCurrentGraph(
  context: MappingContext,
  relativePath: string,
): void {
  mapLookup(context, relativePath, (symbols) =>
    mapWholeFile(symbols, relativePath, 'deleted-file'),
  );
}

function handleAdded(context: MappingContext, relativePath: string): void {
  mapLookup(context, relativePath, (symbols) =>
    mapWholeFile(symbols, relativePath, 'added-file'),
  );
}

function handleModifiedLikePath(
  context: MappingContext,
  relativePath: string,
  ranges: readonly LineRange[],
): void {
  mapLookup(context, relativePath, (symbols) =>
    mapOverlapping(symbols, ranges, relativePath),
  );
}

function handleRenamed(
  context: MappingContext,
  change: ChangedFileRanges,
  relativePath: string,
): void {
  handleAdded(context, relativePath);
  if (change.previousPath !== undefined) {
    mapGoneFromCurrentGraph(
      context,
      canonicalRelativePath(change.previousPath),
    );
  }
}

function dedupeAndSort(symbols: readonly ChangedSymbol[]): ChangedSymbol[] {
  const byQualifiedName = new Map<string, ChangedSymbol>();
  for (const symbol of symbols) {
    if (!byQualifiedName.has(symbol.qualifiedName)) {
      byQualifiedName.set(symbol.qualifiedName, symbol);
    }
  }
  return Array.from(byQualifiedName.values()).sort((a, b) => {
    if (a.filePath !== b.filePath) {
      return a.filePath < b.filePath ? -1 : 1;
    }
    if (a.lineStart !== b.lineStart) {
      return a.lineStart - b.lineStart;
    }
    if (a.qualifiedName === b.qualifiedName) {
      return 0;
    }
    return a.qualifiedName < b.qualifiedName ? -1 : 1;
  });
}

export function mapRangesToSymbols(input: {
  store: CodeGraphStore;
  repoId: string;
  changes: readonly ChangedFileRanges[];
}): { changed: ChangedSymbol[]; unmatchedFiles: string[] } {
  const context: MappingContext = {
    store: input.store,
    repoId: input.repoId,
    changed: [],
    unmatchedFiles: new Set<string>(),
  };

  for (const change of input.changes) {
    const relativePath = canonicalRelativePath(change.relativePath);
    switch (change.status) {
      case 'deleted':
        mapGoneFromCurrentGraph(context, relativePath);
        break;
      case 'added':
        handleAdded(context, relativePath);
        break;
      case 'renamed':
        handleRenamed(context, change, relativePath);
        break;
      case 'modified':
        handleModifiedLikePath(context, relativePath, change.ranges);
        break;
    }
  }

  return {
    changed: dedupeAndSort(context.changed),
    unmatchedFiles: Array.from(context.unmatchedFiles).sort(),
  };
}
