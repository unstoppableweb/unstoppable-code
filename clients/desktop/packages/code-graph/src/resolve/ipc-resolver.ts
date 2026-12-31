import {
  listEdgesForSourceFiles,
  resolutionDependencyKey,
  type ResolutionDependencyCapture,
} from './resolution-dependency-capture';
import type { ResolutionProjectionStore } from './resolution-projection';

const IPC_TARGET_REF_PREFIX = 'ipc:';

export function resolveIpcEdges(input: {
  store: ResolutionProjectionStore;
  capture?: ResolutionDependencyCapture;
  sourceFileIds?: readonly string[];
  repoId: string;
}): number {
  let resolved = 0;
  const kinds = ['IPC_HANDLES', 'IPC_INVOKES'] as const;
  for (const kind of kinds) {
    for (const edge of listEdgesForSourceFiles(
      input.store,
      {
        kind,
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
        if (
          edge.targetRef === null ||
          !edge.targetRef.startsWith(IPC_TARGET_REF_PREFIX)
        ) {
          continue;
        }
        const key = edge.targetRef.slice(IPC_TARGET_REF_PREFIX.length);
        const candidates = input.store.listSymbolsByKindAndName(
          'ipc_channel',
          key,
          input.repoId,
        );
        input.capture?.observeUnknown(
          resolutionDependencyKey.ipcNamespace('key', key),
          candidates,
        );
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
        const channel = candidates[0];
        const channelFile = input.store.getFileById(channel.fileId);
        if (channelFile === null) {
          continue;
        }
        input.store.updateEdgeResolution(edge.id, {
          targetSymbolId: channel.id,
          confidenceTier: 'RESOLVED',
          confidenceScore: 0.95,
          resolverId: 'ipc-channel',
          evidence: {
            ...edge.evidence,
            resolvedPath: channelFile.relativePath,
          },
        });
        resolved += 1;
      } finally {
        endSource?.();
      }
    }
  }
  return resolved;
}
