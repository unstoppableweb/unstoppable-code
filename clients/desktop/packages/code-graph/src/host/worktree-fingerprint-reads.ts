import { stat } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import type { CodeGraphFingerprintMetadata } from '../store/database';
import type { CodeGraphReadFailure } from '../types/code-graph-tools';
import {
  CodeGraphReadFailureError,
  codeGraphReadFailure,
} from './read-failure';

export type CodeGraphFingerprintMetadataReader = (
  dbPath: string,
  cancellationKey: string,
) => Promise<CodeGraphFingerprintMetadata>;

export interface PersistedCodeGraphWorktreeFingerprintRead {
  fingerprint: string | null;
  schemaVersion: number | null;
  extractorVersion: number | null;
  completed: boolean;
  derivedPending?: boolean;
  cacheHit: boolean;
  readFailed: boolean;
  readFailure?: CodeGraphReadFailure;
  durationMs: number;
}

export interface CodeGraphWorktreeFingerprintReads {
  snapshot(
    dbPath: string,
    cancellationKey: string,
  ): Promise<PersistedCodeGraphWorktreeFingerprintRead>;
  completion(dbPath: string, cancellationKey: string): Promise<boolean>;
  clear(dbPath: string): void;
}

function isFileNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

interface CachedFingerprintMetadata {
  identity: string;
  metadata: CodeGraphFingerprintMetadata;
}

export function createCodeGraphWorktreeFingerprintReads(
  reader: () => CodeGraphFingerprintMetadataReader,
): CodeGraphWorktreeFingerprintReads {
  const cache = new Map<string, CachedFingerprintMetadata>();

  async function snapshot(
    dbPath: string,
    cancellationKey: string,
  ): Promise<PersistedCodeGraphWorktreeFingerprintRead> {
    const startedAtMs = performance.now();
    const elapsed = (): number => Math.max(0, performance.now() - startedAtMs);

    let identity: string;
    try {
      const stats = await stat(dbPath);
      identity = `${stats.mtimeMs}:${stats.size}`;
    } catch (error) {
      if (!isFileNotFoundError(error)) {
        return {
          fingerprint: null,
          schemaVersion: null,
          extractorVersion: null,
          completed: false,
          cacheHit: false,
          readFailed: true,
          readFailure: 'database-error',
          durationMs: elapsed(),
        };
      }
      return {
        fingerprint: null,
        schemaVersion: null,
        extractorVersion: null,
        completed: false,
        cacheHit: false,
        readFailed: false,
        durationMs: elapsed(),
      };
    }

    const cached = cache.get(dbPath);
    if (cached !== undefined && cached.identity === identity) {
      return {
        ...cached.metadata,
        cacheHit: true,
        readFailed: false,
        durationMs: elapsed(),
      };
    }

    try {
      const metadata = await reader()(dbPath, cancellationKey);
      cache.set(dbPath, { identity, metadata });
      return {
        ...metadata,
        cacheHit: false,
        readFailed: false,
        durationMs: elapsed(),
      };
    } catch (error) {
      return {
        fingerprint: null,
        schemaVersion: null,
        extractorVersion: null,
        completed: false,
        cacheHit: false,
        readFailed: true,
        readFailure: codeGraphReadFailure(error),
        durationMs: elapsed(),
      };
    }
  }

  return {
    snapshot,
    async completion(dbPath, cancellationKey) {
      const read = await snapshot(dbPath, cancellationKey);
      if (read.readFailed) {
        throw new CodeGraphReadFailureError(
          read.readFailure ?? 'database-error',
        );
      }
      return read.completed;
    },
    clear(dbPath) {
      cache.delete(dbPath);
    },
  };
}
