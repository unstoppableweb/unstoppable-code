import type {
  MemorySyncMode,
  MemorySyncScopeState,
} from '@canopy/agent-transcript/chat-state/memory-sync';
export type {
  MemorySyncMode,
  MemorySyncScopeState,
} from '@canopy/agent-transcript/chat-state/memory-sync';

export type MemorySyncAvailability = 'signed_out' | 'not_offered' | 'available';

export type MemorySyncConnection =
  | 'starting'
  | 'running'
  | 'standby'
  | 'paused'
  | 'unavailable'
  | 'update_required'
  | 'stopped';

export interface MemorySyncSettingsView {
  enabled: boolean;
  userScope: MemorySyncMode;
  defaultProjectScope: MemorySyncMode;
  serverConsolidation: 'allowed' | 'disallowed';
  serverConsolidationAvailable: boolean;
}

export type MemorySyncSettingsPatch = Partial<
  Pick<
    MemorySyncSettingsView,
    'enabled' | 'userScope' | 'defaultProjectScope' | 'serverConsolidation'
  >
>;

export type MemorySyncConflictReason = 'overlap' | 'too_costly' | 'too_large';

export interface MemorySyncConflictSummary {
  path: string;
  detectedAt: string;
  reason: MemorySyncConflictReason;
  merged: boolean;
}

export interface MemorySyncUserScope {
  state: MemorySyncScopeState;
  lastSyncedAt: string | null;
  waitingToSend: number;
  keptOnDevice: number;
  conflicts: MemorySyncConflictSummary[];
  preMergeRevision: number | null;
  problem: string | null;
}

export interface MemorySyncProjectMemory {
  workspaceId: string;
  mode: MemorySyncMode | null;
  state: 'sync' | 'device_only' | 'stopped';
  reason: 'private_memory' | 'detached' | 'moved' | 'kept_on_device' | null;
  changeable: boolean;
  needsFirstEnable: boolean;
}

export interface MemorySyncAccountRequest {
  accountId: string | null;
}

export interface MemorySyncState {
  accountId?: string | null;
  availability: MemorySyncAvailability;
  connection: MemorySyncConnection | null;
  settings: MemorySyncSettingsView | null;
  user: MemorySyncUserScope | null;
  projects: MemorySyncProjectMemory[];
  deviceLabel: string | null;
}

export type MemorySyncControlResult =
  | {
      ok: true;
      state: MemorySyncState;
      refusedNotes?: number;
    }
  | { ok: false; code: string; state: MemorySyncState };

export interface MemorySyncDocument {
  path: string;
  content: string;
}

export interface MemorySyncMergePreview {
  previewId: string;
  kind: 'upload' | 'merge' | 'keep';
  cloud: MemorySyncDocument[];
  device: MemorySyncDocument[];
  result: MemorySyncDocument[];
  deviceNotes: number;
  keptOnDevice: number;
  skipped: number;
  skippedNotText: number;
  tooLargeAsNotes: number;
}

export type MemorySyncPreviewResult =
  | { ok: true; preview: MemorySyncMergePreview }
  | { ok: false; code: string };

export type MemorySyncConflictVersion =
  | { kind: 'text'; text: string }
  | { kind: 'deleted' }
  | { kind: 'not_text' };

export interface MemorySyncConflict {
  path: string;
  detectedAt: string;
  reason: MemorySyncConflictReason;
  merged: boolean;
  cloud: MemorySyncConflictVersion;
  mine: MemorySyncConflictVersion;
}

export type MemorySyncConflictAction = 'restore' | 'dismiss';

export type MemorySyncRevisionKind =
  | 'consolidation'
  | 'manual_edit'
  | 'import'
  | 'merge'
  | 'restore'
  | 'migration';

export type MemorySyncAuthor =
  | { kind: 'computer'; name: string }
  | { kind: 'cloud' }
  | { kind: 'web' };

export interface MemorySyncRevision {
  revision: number;
  kind: MemorySyncRevisionKind;
  committedAt: string;
  author: MemorySyncAuthor;
  changedDocuments: number;
  consumedNotes: number;
  restoredFromRevision: number | null;
}

export type MemorySyncHistoryResult =
  | {
      ok: true;
      revisions: MemorySyncRevision[];
      nextBefore: number | null;
      currentRevision: number;
    }
  | { ok: false; code: string };
