import type { FileTabViewMode } from '@canopy/desktop-shared/types';
import {
  isRichDocumentRenderKind,
  resolveFileRenderKind,
} from '@canopy/ui-app/file-kind';
import { initialFileTabViewMode } from './initial-view-mode';

export interface FileViewModeIdentity {
  readonly projectId: string | undefined;
  readonly worktreeId: string | undefined;
  readonly absolutePath: string | undefined;
}

type RememberedFileViewMode = Exclude<FileTabViewMode, 'diff'>;

interface RememberedEntry {
  readonly mode: RememberedFileViewMode;
  readonly sequence: number;
  readonly chosenInTabId?: string;
  readonly snapshotInTabId?: string;
}

export interface FileViewModeObservation {
  readonly sequence: number;
  readonly tabId: string;
}

const rememberedModes = new Map<string, RememberedEntry>();
let lastSequence = 0;

function memoryKey(identity: FileViewModeIdentity): string | null {
  const { projectId, worktreeId, absolutePath } = identity;
  if (!projectId || !worktreeId || !absolutePath) return null;
  return JSON.stringify([projectId, worktreeId, absolutePath]);
}

export function nextFileViewModeSequence(): number {
  lastSequence += 1;
  return lastSequence;
}

function remember(
  identity: FileViewModeIdentity,
  mode: FileTabViewMode | undefined,
  observation: FileViewModeObservation,
  origin: 'choice' | 'snapshot',
): void {
  if (mode === undefined || mode === 'diff') return;
  const key = memoryKey(identity);
  if (key === null) return;
  const existing = rememberedModes.get(key);
  if (
    existing &&
    existing.sequence > observation.sequence &&
    !(origin === 'choice' && existing.snapshotInTabId === observation.tabId)
  ) {
    return;
  }
  if (origin === 'snapshot' && existing?.chosenInTabId === observation.tabId) {
    return;
  }
  rememberedModes.set(key, {
    mode,
    sequence: observation.sequence,
    ...(origin === 'choice'
      ? { chosenInTabId: observation.tabId }
      : { snapshotInTabId: observation.tabId }),
  });
}

export function rememberFileViewModeChoice(
  identity: FileViewModeIdentity,
  mode: FileTabViewMode,
  observation: FileViewModeObservation,
): void {
  remember(identity, mode, observation, 'choice');
}

export function rememberClosedFileViewMode(
  identity: FileViewModeIdentity,
  mode: FileTabViewMode | undefined,
  observation: FileViewModeObservation,
): void {
  remember(identity, mode, observation, 'snapshot');
}

export function rememberFileViewModeBeforeDiff(
  identity: FileViewModeIdentity,
  mode: FileTabViewMode | undefined,
  observation: FileViewModeObservation,
): void {
  remember(identity, mode, observation, 'snapshot');
}

function basename(path: string): string {
  return path.slice(
    Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1,
  );
}

function isModeValidForFile(
  mode: RememberedFileViewMode,
  absolutePath: string,
): boolean {
  if (mode === 'raw') {
    const kind = resolveFileRenderKind({ path: basename(absolutePath) });
    return kind !== 'image' && !isRichDocumentRenderKind(kind);
  }
  return initialFileTabViewMode(absolutePath) === mode;
}

export function readRememberedFileViewMode(
  identity: FileViewModeIdentity,
): RememberedFileViewMode | undefined {
  const key = memoryKey(identity);
  if (key === null || !identity.absolutePath) return undefined;
  const entry = rememberedModes.get(key);
  if (!entry) return undefined;
  return isModeValidForFile(entry.mode, identity.absolutePath)
    ? entry.mode
    : undefined;
}

export function resolveNewFileTabViewMode(
  identity: FileViewModeIdentity,
  explicitMode?: FileTabViewMode,
): FileTabViewMode | undefined {
  if (explicitMode) return explicitMode;
  return (
    readRememberedFileViewMode(identity) ??
    (identity.absolutePath
      ? initialFileTabViewMode(identity.absolutePath)
      : undefined)
  );
}
