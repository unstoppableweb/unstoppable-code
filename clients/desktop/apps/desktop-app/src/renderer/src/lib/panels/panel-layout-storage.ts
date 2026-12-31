import {
  isWorkspaceLayoutMode,
  type LoadWorktreeModeRequest,
  type LoadWorktreeModeResponse,
  type LoadWorktreePanelLayoutRequest,
  type LoadWorktreePanelLayoutResponse,
  type SaveWorktreeModeRequest,
  type SaveWorktreePanelLayoutRequest,
  type WorkspaceLayoutMode,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { namesPairedComputer } from '@/lib/paired-storage';
import { registerPairedTeardown } from '@/lib/paired-teardown';

const STORAGE_KEY = 'canopy.webCorePanelLayouts.v1';
const STORED_LAYOUT_LIMIT = 200;

interface StoredScope {
  layout?: unknown;
  mode?: WorkspaceLayoutMode;
}

type StoredScopes = Record<string, StoredScope>;

const pairedScopes: StoredScopes = {};

registerPairedTeardown('paired panel layout copies', (drops) => {
  for (const key of Object.keys(pairedScopes))
    if (drops(key)) delete pairedScopes[key];
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readScopes(): StoredScopes {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const scopes: StoredScopes = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!isRecord(value) || namesPairedComputer(key)) continue;
      scopes[key] = {
        ...('layout' in value ? { layout: value.layout } : {}),
        ...(isWorkspaceLayoutMode(value.mode) ? { mode: value.mode } : {}),
      };
    }
    return scopes;
  } catch (error) {
    reportClientAppError(error);
    return {};
  }
}

function writeScope(key: string, patch: StoredScope): void {
  if (namesPairedComputer(key)) {
    pairedScopes[key] = { ...pairedScopes[key], ...patch };
    return;
  }
  const scopes = readScopes();
  const next: StoredScope = { ...scopes[key], ...patch };
  delete scopes[key];
  const kept = Object.entries(scopes).slice(-(STORED_LAYOUT_LIMIT - 1));
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(Object.fromEntries([...kept, [key, next]])),
    );
  } catch (error) {
    reportClientAppError(error);
  }
}

function scopeKey(request: { projectId: string; worktreeId: string }): string {
  return `${request.projectId}/${request.worktreeId}`;
}

function scopeFor(key: string): StoredScope | undefined {
  return namesPairedComputer(key) ? pairedScopes[key] : readScopes()[key];
}

export const webCorePanelLayouts = {
  loadLayout: (
    request: LoadWorktreePanelLayoutRequest,
  ): LoadWorktreePanelLayoutResponse => ({
    layout: scopeFor(scopeKey(request))?.layout ?? null,
  }),
  saveLayout: (request: SaveWorktreePanelLayoutRequest): void => {
    writeScope(scopeKey(request), {
      layout: {
        ...request.layout,
        hasUserChanges: request.hasUserChanges !== false,
      },
    });
  },
  loadMode: (request: LoadWorktreeModeRequest): LoadWorktreeModeResponse => ({
    mode: scopeFor(scopeKey(request))?.mode ?? null,
  }),
  saveMode: (request: SaveWorktreeModeRequest): void => {
    writeScope(scopeKey(request), { mode: request.mode });
  },
};
