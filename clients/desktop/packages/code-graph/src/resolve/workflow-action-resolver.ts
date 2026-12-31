import { fileQualifiedName } from '../ids';
import {
  listEdgesForSourceFiles,
  resolutionDependencyKey,
  type ResolutionDependencyCapture,
} from './resolution-dependency-capture';
import type { ResolutionProjectionStore } from './resolution-projection';

const ACTION_MANIFEST_BASENAMES = ['action.yml', 'action.yaml'] as const;

function localActionDirectory(targetRef: string): string | null {
  if (!targetRef.startsWith('./')) {
    return null;
  }
  const canonical = fileQualifiedName(targetRef).replace(/\/+$/, '');
  if (canonical === '..' || canonical.startsWith('../')) {
    return null;
  }
  return canonical;
}

function joinRepoRelative(directory: string, basename: string): string {
  return directory === '' ? basename : `${directory}/${basename}`;
}

export function resolveWorkflowActionEdges(input: {
  store: ResolutionProjectionStore;
  capture?: ResolutionDependencyCapture;
  sourceFileIds?: readonly string[];
  repoId: string;
}): number {
  let resolved = 0;
  for (const edge of listEdgesForSourceFiles(
    input.store,
    {
      kind: 'USES_PIPELINE_ACTION',
      unresolvedOnly: input.capture === undefined ? true : undefined,
      repoId: input.repoId,
    },
    input.sourceFileIds,
  )) {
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
      const directory = localActionDirectory(edge.targetRef);
      input.capture?.observe(
        resolutionDependencyKey.workflowAction(edge.targetRef),
        { local: directory !== null, directory },
      );
      if (directory === null) {
        continue;
      }
      const candidates: Array<{ id: string; resolvedPath: string }> = [];
      for (const basename of ACTION_MANIFEST_BASENAMES) {
        const candidatePath = joinRepoRelative(directory, basename);
        const symbol = input.store.getSymbolByQualifiedName(
          fileQualifiedName(candidatePath),
          input.repoId,
        );
        input.capture?.observeUnknown(
          resolutionDependencyKey.workflowManifest(candidatePath),
          symbol,
        );
        if (symbol !== null) {
          candidates.push({ id: symbol.id, resolvedPath: candidatePath });
        }
      }
      if (candidates.length === 0) {
        continue;
      }
      if (candidates.length > 1) {
        input.store.updateEdgeEvidence(edge.id, {
          ...edge.evidence,
          candidates: candidates.length,
        });
        continue;
      }
      const [match] = candidates;
      input.store.updateEdgeResolution(edge.id, {
        targetSymbolId: match.id,
        confidenceTier: 'RESOLVED',
        confidenceScore: 0.95,
        resolverId: 'workflow-action',
        evidence: { ...edge.evidence, resolvedPath: match.resolvedPath },
      });
      resolved += 1;
    } finally {
      endSource?.();
    }
  }
  return resolved;
}
