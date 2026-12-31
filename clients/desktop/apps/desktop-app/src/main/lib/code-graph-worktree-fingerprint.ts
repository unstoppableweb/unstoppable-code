import {
  createCodeGraphWorktreeFingerprintReads,
  type CodeGraphFingerprintMetadataReader,
  type PersistedCodeGraphWorktreeFingerprintRead,
} from '@canopy/code-graph/host/worktree-fingerprint-reads';
import {
  CodeGraphReadFailureError,
  runCodeGraphWorkerRead,
} from '../code-graph/read-runner';

const workerMetadataReader: CodeGraphFingerprintMetadataReader = async (
  dbPath,
  cancellationKey,
) => {
  const response = await runCodeGraphWorkerRead({
    key: cancellationKey,
    kind: 'fingerprint-metadata',
    request: { dbPath, task: { kind: 'fingerprint-metadata' } },
  });
  if (!response.ok) {
    throw new CodeGraphReadFailureError(response.code);
  }
  if (response.result.kind !== 'fingerprint-metadata') {
    throw new Error('Code-graph read worker returned an unexpected result.');
  }
  return response.result.value;
};

const reads = createCodeGraphWorktreeFingerprintReads(
  () => workerMetadataReader,
);

export function readPersistedCodeGraphWorktreeFingerprintSnapshot(
  dbPath: string,
  cancellationKey: string,
): Promise<PersistedCodeGraphWorktreeFingerprintRead> {
  return reads.snapshot(dbPath, cancellationKey);
}

export function readCodeGraphWorktreeCompletion(
  dbPath: string,
  cancellationKey: string,
): Promise<boolean> {
  return reads.completion(dbPath, cancellationKey);
}

export function clearCodeGraphWorktreeFingerprintCache(dbPath: string): void {
  reads.clear(dbPath);
}
