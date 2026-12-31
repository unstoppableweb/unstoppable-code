import * as path from 'node:path';
import { canonicalRelativePath, fileQualifiedName } from '../ids';
import {
  listEdgesForSourceFiles,
  resolutionDependencyKey,
  type ResolutionDependencyCapture,
} from './resolution-dependency-capture';
import type { ResolutionProjectionStore } from './resolution-projection';

interface ResolvedDocTarget {
  symbolId: string;
  resolvedPath: string;
}

function tryCandidate(
  store: ResolutionProjectionStore,
  repoId: string,
  rootPath: string,
  candidateAbsolute: string,
  capture?: ResolutionDependencyCapture,
  fragment = '',
): ResolvedDocTarget | null {
  const relative = path.relative(rootPath, candidateAbsolute);
  if (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  const resolvedPath = canonicalRelativePath(relative);
  const symbol = store.getSymbolByQualifiedName(
    fileQualifiedName(resolvedPath),
    repoId,
  );
  capture?.observeUnknown(
    resolutionDependencyKey.docPathFragment(resolvedPath, fragment),
    symbol,
  );
  return symbol === null ? null : { symbolId: symbol.id, resolvedPath };
}

function resolveTarget(
  store: ResolutionProjectionStore,
  repoId: string,
  rootPath: string,
  containingDir: string,
  targetRef: string,
  capture?: ResolutionDependencyCapture,
): ResolvedDocTarget | null {
  const fragment = targetRef.includes('#')
    ? targetRef.slice(targetRef.indexOf('#') + 1)
    : '';
  if (targetRef.startsWith('/')) {
    return tryCandidate(
      store,
      repoId,
      rootPath,
      path.resolve(rootPath, targetRef.slice(1)),
      capture,
      fragment,
    );
  }
  const dirRelative = tryCandidate(
    store,
    repoId,
    rootPath,
    path.resolve(containingDir, targetRef),
    capture,
    fragment,
  );
  if (dirRelative !== null) {
    return dirRelative;
  }
  return tryCandidate(
    store,
    repoId,
    rootPath,
    path.resolve(rootPath, targetRef),
    capture,
    fragment,
  );
}

export function resolveDocLinkEdges(input: {
  store: ResolutionProjectionStore;
  capture?: ResolutionDependencyCapture;
  sourceFileIds?: readonly string[];
  repoId: string;
  rootPath: string;
}): number {
  let resolved = 0;
  const edges = listEdgesForSourceFiles(
    input.store,
    {
      kind: 'DOCUMENTS',
      unresolvedOnly: input.capture === undefined ? true : undefined,
      repoId: input.repoId,
    },
    input.sourceFileIds,
  );
  for (const edge of edges) {
    const endSource = input.capture?.beginSource({
      sourceFileId: edge.sourceFileId,
      sourceEdgeId: edge.id,
    });
    try {
      input.capture?.observeUnknown(
        resolutionDependencyKey.sourceLexical(edge.sourceFileId, edge.id),
        edge,
      );
      if (edge.targetSymbolId !== null) {
        input.store.getFileById(edge.sourceFileId);
        input.store.listSymbolsForFile(edge.sourceFileId);
        continue;
      }
      if (edge.targetRef === null) {
        continue;
      }
      const sourceFile = input.store.getFileById(edge.sourceFileId);
      if (sourceFile === null) {
        continue;
      }
      const bound = resolveTarget(
        input.store,
        input.repoId,
        input.rootPath,
        path.dirname(sourceFile.absolutePath),
        edge.targetRef,
        input.capture,
      );
      if (bound === null) {
        continue;
      }
      input.store.updateEdgeResolution(edge.id, {
        targetSymbolId: bound.symbolId,
        confidenceTier: 'RESOLVED',
        confidenceScore: 0.95,
        resolverId: 'doc-link',
        evidence: { ...edge.evidence, resolvedPath: bound.resolvedPath },
      });
      resolved += 1;
    } finally {
      endSource?.();
    }
  }
  return resolved;
}
