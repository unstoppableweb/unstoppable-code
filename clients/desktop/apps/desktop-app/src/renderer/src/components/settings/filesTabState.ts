import type {
  FileIndexingCustomGlob,
  FileIndexingPreferences,
  FileLabelBucket,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import {
  holdsStoredPreferences,
  standInRowLoad,
  type PreferenceMarkers,
  type UnconfirmedRowLoad,
} from './stored-preference-reads';
import {
  BUILTIN_INDEX_GLOBS,
  BUILTIN_INDEX_GLOB_IDS,
  type BuiltinIndexGlob,
} from '@canopy/desktop-shared/file-indexing';
import { mergeFileLabelsWithBuiltins } from '@canopy/desktop-shared/file-labels';

type FilesTabPreferencesSnapshot = Pick<
  PreferencesData,
  'fileAutoSave' | 'fileIndexing'
> &
  Partial<Pick<PreferencesData, 'fileLabels'>> &
  PreferenceMarkers;

export interface FilesTabPreferencesApi {
  loadPreferences: () => Promise<FilesTabPreferencesSnapshot>;
  savePreferences?: (
    update: Partial<PreferencesData>,
  ) => Promise<PreferencesData>;
}

export interface FilesTabBuiltinRow {
  id: string;
  label: string;
  pattern: string;
  enabled: boolean;
}

export type FilesTabCustomRow = FileIndexingCustomGlob;

export interface FilesTabLoadingState {
  status: 'loading';
}

export interface FilesTabErrorState {
  status: 'error';
  load: UnconfirmedRowLoad;
}

export interface FilesTabReadyState {
  status: 'ready';
  autoSaveEnabled: boolean;
  fileIndexing: FileIndexingPreferences;
  builtinRows: FilesTabBuiltinRow[];
  customRows: FilesTabCustomRow[];
  saveStatus: 'idle' | 'saving' | 'error';
  fileLabels: FileLabelBucket[];
  labelsSaveStatus: 'idle' | 'saving' | 'error';
}

export type FilesTabState =
  | FilesTabLoadingState
  | FilesTabErrorState
  | FilesTabReadyState;

export function getBuiltinRows(
  fileIndexing: FileIndexingPreferences,
): FilesTabBuiltinRow[] {
  const disabled = new Set(fileIndexing.disabledBuiltinGlobIds);
  return BUILTIN_INDEX_GLOBS.map((g: BuiltinIndexGlob) => ({
    id: g.id,
    label: g.label,
    pattern: g.pattern,
    enabled: !disabled.has(g.id),
  }));
}

export function getCustomRows(
  fileIndexing: FileIndexingPreferences,
): FilesTabCustomRow[] {
  return fileIndexing.customGlobs.map((g) => ({ ...g }));
}

export function validateNewCustomGlob(
  pattern: string,
  existingPatterns: ReadonlyArray<string>,
): string | null {
  const trimmed = pattern.trim();
  if (trimmed.length === 0) {
    return 'Enter a glob pattern.';
  }
  if (existingPatterns.includes(trimmed)) {
    return 'This glob is already listed.';
  }
  return null;
}

export async function loadFilesTabState(
  api: FilesTabPreferencesApi,
): Promise<FilesTabErrorState | FilesTabReadyState> {
  try {
    const prefs = await api.loadPreferences();
    if (!holdsStoredPreferences(prefs)) {
      return { status: 'error', load: standInRowLoad(prefs) };
    }
    const fileIndexing = normalizeFileIndexing(prefs.fileIndexing);
    return {
      status: 'ready',
      autoSaveEnabled: !!prefs.fileAutoSave,
      fileIndexing,
      builtinRows: getBuiltinRows(fileIndexing),
      customRows: getCustomRows(fileIndexing),
      saveStatus: 'idle',
      fileLabels: mergeFileLabelsWithBuiltins(prefs.fileLabels ?? []),
      labelsSaveStatus: 'idle',
    };
  } catch {
    return { status: 'error', load: {} };
  }
}

function normalizeFileIndexing(
  value: FileIndexingPreferences | undefined,
): FileIndexingPreferences {
  if (!value) {
    return { disabledBuiltinGlobIds: [], customGlobs: [] };
  }
  const seenDisabled = new Set<string>();
  const disabledBuiltinGlobIds: string[] = [];
  for (const id of value.disabledBuiltinGlobIds ?? []) {
    if (!BUILTIN_INDEX_GLOB_IDS.has(id)) continue;
    if (seenDisabled.has(id)) continue;
    seenDisabled.add(id);
    disabledBuiltinGlobIds.push(id);
  }
  const seenPatterns = new Set<string>();
  const customGlobs: FileIndexingCustomGlob[] = [];
  for (const entry of value.customGlobs ?? []) {
    const trimmed = entry.pattern?.trim();
    if (!trimmed) continue;
    if (seenPatterns.has(trimmed)) continue;
    seenPatterns.add(trimmed);
    customGlobs.push({
      id: entry.id,
      pattern: trimmed,
      enabled: typeof entry.enabled === 'boolean' ? entry.enabled : true,
    });
  }
  return { disabledBuiltinGlobIds, customGlobs };
}
