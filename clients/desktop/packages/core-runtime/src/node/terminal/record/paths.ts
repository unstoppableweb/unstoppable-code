import { join } from 'node:path';
import type { WorkerTerminalRecordLegacyLayout } from '@canopy/protocol/canopy-core';
import { worktreeStorageKey } from '../../w5/worktree-storage-keys';

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

export class TerminalRecordPathError extends Error {
  public constructor(label: string) {
    super(`Invalid terminal record ${label}`);
    this.name = 'TerminalRecordPathError';
  }
}

function segment(value: string, label: string): string {
  if (!SAFE_SEGMENT.test(value) || value === '.' || value === '..')
    throw new TerminalRecordPathError(label);
  return value;
}

export function terminalRecordsRoot(dataRoot: string): string {
  return join(dataRoot, 'terminal-records');
}

export function terminalRecordProjectDir(
  dataRoot: string,
  projectId: string,
): string {
  return join(terminalRecordsRoot(dataRoot), segment(projectId, 'projectId'));
}

export function terminalRecordDir(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): string {
  return join(
    terminalRecordProjectDir(dataRoot, projectId),
    segment(worktreeStorageKey(projectId, worktreeId), 'worktreeId'),
  );
}

export function legacyTerminalStatePath(
  dataRoot: string,
  layout: WorkerTerminalRecordLegacyLayout,
  projectId: string,
  worktreeId: string,
): string {
  return join(
    dataRoot,
    layout,
    segment(projectId, 'projectId'),
    'worktree-data',
    segment(worktreeStorageKey(projectId, worktreeId), 'worktreeId'),
    'terminal-state.json',
  );
}
