import { parseCodeGraphSnapshotEnvelope } from '../snapshot/envelope';
import type { CodeGraphSnapshotImportResult } from '../snapshot/import';
import type { CodeGraphSnapshotEnvelope } from '../types/code-graph-tools';
import { CodeGraphReadFailureError } from './read-failure';
import {
  assertScope,
  CodeGraphReadServiceError,
  runCodeGraphReadTask,
  targetRepository,
  type CodeGraphReadServiceHost,
  type CodeGraphWorktreeScope,
} from './read-service';
import { outcomeOf, type CodeGraphReadWorkerOutcome } from './read-worker';

export interface CodeGraphSnapshotWorker {
  exportSnapshot(
    params: { scope: CodeGraphWorktreeScope; repoId?: string },
    signal: AbortSignal,
  ): Promise<CodeGraphReadWorkerOutcome<{ snapshot: unknown }>>;
  importSnapshot(
    params: {
      scope: CodeGraphWorktreeScope;
      repoId?: string;
      snapshot: unknown;
    },
    signal: AbortSignal,
  ): Promise<CodeGraphReadWorkerOutcome<CodeGraphSnapshotImportResult>>;
}

/**
 * Only the daemon composes snapshot transfers. They share the read scheduler
 * and its failure mapping, but the desktop read service needs no snapshot codec.
 */
export function createCodeGraphSnapshotWorker(
  host: CodeGraphReadServiceHost,
): CodeGraphSnapshotWorker {
  return {
    exportSnapshot: ({ scope, repoId }, signal) =>
      outcomeOf(async () => {
        assertScope(scope);
        const repository = await targetRepository(host, scope, repoId);
        if (!host.hasGraph(scope))
          throw new CodeGraphReadServiceError(
            'failed-precondition',
            'This worktree has no code graph yet.',
          );
        const result = await runCodeGraphReadTask(
          host,
          scope,
          'snapshot-export',
          {
            kind: 'snapshot-export',
            repoId: repository.repoId,
            generatedAt: host.now().toISOString(),
          },
          signal,
        );
        if (result.kind !== 'snapshot-export')
          throw new CodeGraphReadFailureError('invalid-response');
        if (result.value === null)
          throw new CodeGraphReadServiceError(
            'failed-precondition',
            'This repository has no code graph yet.',
          );
        return { snapshot: result.value };
      }),
    importSnapshot: ({ scope, repoId, snapshot }, signal) =>
      outcomeOf(async () => {
        assertScope(scope);
        let envelope: CodeGraphSnapshotEnvelope;
        try {
          envelope = parseCodeGraphSnapshotEnvelope(snapshot);
        } catch (error) {
          throw new CodeGraphReadServiceError(
            'invalid-argument',
            error instanceof Error
              ? error.message
              : 'The snapshot is not a code graph snapshot.',
          );
        }
        const repository = await targetRepository(host, scope, repoId);
        if (host.buildState(scope) !== 'idle')
          throw new CodeGraphReadServiceError(
            'failed-precondition',
            'A code graph build is queued or running for this worktree.',
          );
        const result = await runCodeGraphReadTask(
          host,
          scope,
          'snapshot-import',
          {
            kind: 'snapshot-import',
            repoId: repository.repoId,
            rootPath: repository.rootPath,
            envelope,
          },
          signal,
        );
        if (result.kind !== 'snapshot-import')
          throw new CodeGraphReadFailureError('invalid-response');
        return result.value;
      }),
  };
}
