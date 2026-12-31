import { basename, dirname, join } from 'node:path';
import type { ChatJournalRecord } from '@canopy/agent-transcript/chat-state/types';
import { writeJsonValuesCooperatively } from '../../storage/cooperative-json';
import { confinedFsFor } from '../../storage/confined-fs';
import { fsyncDirectory as storageFsyncDirectory } from '../../storage/directory-sync';

export interface ChatJournalDiagnostic {
  kind:
    | 'partial_tail'
    | 'malformed_record'
    | 'advisory_threshold_exceeded'
    | 'repaired_snapshot'
    | 'regressed_snapshot'
    | 'unrecoverable_snapshot'
    | 'unrecoverable_journal';
  message: string;
  quarantinePath?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const JOURNAL_SOURCES = new Set([
  'renderer-command',
  'provider',
  'terminal',
  'automation',
  'portal',
  'hook',
  'import',
  'migration',
]);

export function isChatJournalRecord(
  value: unknown,
): value is ChatJournalRecord {
  return (
    isRecord(value) &&
    value.v === 1 &&
    typeof value.revision === 'number' &&
    Number.isSafeInteger(value.revision) &&
    value.revision > 0 &&
    typeof value.mutationId === 'string' &&
    value.mutationId.length > 0 &&
    typeof value.occurredAt === 'string' &&
    typeof value.source === 'string' &&
    JOURNAL_SOURCES.has(value.source) &&
    Array.isArray(value.mutations) &&
    value.mutations.length > 0
  );
}

export async function writeSyncedJsonTemp(
  targetPath: string,
  value: unknown,
  options: { shouldAbort?: () => boolean } = {},
): Promise<string> {
  const files = confinedFsFor(dirname(targetPath));
  await files.mkdir(dirname(targetPath), { recursive: true });
  const tempPath = join(
    dirname(targetPath),
    `.${basename(targetPath)}.${process.pid}.${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}.tmp`,
  );
  try {
    await writeJsonValuesCooperatively(tempPath, [value], {
      pretty: true,
      shouldAbort: options.shouldAbort,
      files,
    });
    return tempPath;
  } catch (error) {
    await files.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function fsyncDirectory(directoryPath: string): Promise<void> {
  await storageFsyncDirectory(directoryPath);
}
