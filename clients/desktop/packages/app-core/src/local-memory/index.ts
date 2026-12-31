import type { BotId } from '@canopy/protocol/chat-targets';
import type { MemoryConsolidationMetrics } from '@canopy/protocol/local-memory';

export type LocalMemoryScope =
  | { readonly scope: 'user' }
  | { readonly scope: 'workspace'; readonly workspaceId: string }
  | { readonly scope: 'bot'; readonly botId: BotId };

export interface LocalMemoryFile {
  readonly fileKey: string;
  readonly kind: 'index' | 'topic' | 'inbox';
  readonly modifiedAt: string;
  readonly sizeBytes: number;
  readonly title?: string;
  readonly excerpt?: string;
  readonly source?: { readonly provider: string; readonly chatId: string };
  readonly usageCount?: number;
  readonly deviceLabel?: string;
}

export interface LocalMemoryDocumentItem {
  readonly id: string;
  readonly kind: 'heading' | 'list-item' | 'paragraph' | 'code' | 'block';
  readonly text: string;
  readonly level?: number;
  readonly children: readonly LocalMemoryDocumentItem[];
}

export interface LocalMemoryFileDocument {
  readonly fileKey: string;
  readonly revision: string;
  readonly items: readonly LocalMemoryDocumentItem[];
  readonly markdown?: string;
}

export interface LocalMemoryStatus {
  readonly pendingNotes: number;
  readonly metrics?: MemoryConsolidationMetrics | null;
  readonly running: boolean;
  readonly rebuilding: boolean;
  readonly lastRunAt: string | null;
  readonly lastResult: 'success' | 'skipped' | 'failed' | 'cancelled' | null;
  readonly lastReason: string | null;
  readonly lastConsolidatedAt: string | null;
}

export interface LocalMemoryRebuildOutcome {
  readonly rebuild: {
    readonly status: 'completed' | 'stopped' | 'failed' | 'skipped';
    readonly reason?: string;
  };
  readonly status: LocalMemoryStatus;
}

export interface LocalMemoryChatRef {
  readonly title: string;
}

export interface LocalMemoryClient {
  list(scope: LocalMemoryScope): Promise<readonly LocalMemoryFile[]>;
  read(
    scope: LocalMemoryScope,
    fileKey: string,
  ): Promise<LocalMemoryFileDocument>;
  updateFile(
    scope: LocalMemoryScope,
    request: {
      readonly fileKey: string;
      readonly revision: string;
      readonly title?: string;
      readonly body: string;
    },
  ): Promise<LocalMemoryFileDocument>;
  deleteFile(
    scope: LocalMemoryScope,
    request: { readonly fileKey: string; readonly revision: string },
  ): Promise<void>;
  status(scope: LocalMemoryScope): Promise<LocalMemoryStatus>;
  consolidate?(scope: LocalMemoryScope): Promise<LocalMemoryStatus>;
  rebuild?(
    scope: LocalMemoryScope,
    accountId?: string | null,
  ): Promise<LocalMemoryRebuildOutcome>;
  watch(scope: LocalMemoryScope, onChange: () => void): () => void;
  lookupChats(
    chatIds: readonly string[],
  ): Promise<ReadonlyMap<string, LocalMemoryChatRef>>;
  watchChats(onChange: () => void): () => void;
  openChat(
    chatId: string,
  ): Promise<{ ok: true } | { ok: false; message: string }>;
  openSettings(): void;
  openLink(url: string): void;
  readonly sync?: LocalMemorySyncClient;
  listBotScopes?(): Promise<readonly BotId[]>;
}

export type LocalMemorySyncAvailability =
  | 'signed_out'
  | 'not_offered'
  | 'available';

export type LocalMemorySyncConnection =
  | 'starting'
  | 'running'
  | 'standby'
  | 'paused'
  | 'unavailable'
  | 'update_required'
  | 'stopped';

export type LocalMemorySyncMode = 'sync' | 'device_only';

export interface LocalMemorySyncSettings {
  readonly enabled: boolean;
  readonly userScope: LocalMemorySyncMode;
  readonly defaultProjectScope: LocalMemorySyncMode;
  readonly serverConsolidation: 'allowed' | 'disallowed';
  readonly serverConsolidationAvailable: boolean;
}

export type LocalMemorySyncSettingsPatch = {
  readonly enabled?: boolean;
  readonly userScope?: LocalMemorySyncMode;
  readonly defaultProjectScope?: LocalMemorySyncMode;
  readonly serverConsolidation?: 'allowed' | 'disallowed';
};

export type LocalMemorySyncScopeState =
  | 'syncing'
  | 'paused'
  | 'device_only'
  | 'repair_needed'
  | 'deleted_in_cloud'
  | 'needs_first_enable'
  | 'merging'
  | 'not_started';

export interface LocalMemorySyncUserScope {
  readonly state: LocalMemorySyncScopeState;
  readonly lastSyncedAt: string | null;
  readonly waitingToSend: number;
  readonly keptOnDevice: number;
  readonly conflicts: readonly LocalMemorySyncConflictSummary[];
  readonly preMergeRevision: number | null;
  readonly problem: string | null;
}

export interface LocalMemorySyncProjectMemory {
  readonly workspaceId: string;
  readonly mode: LocalMemorySyncMode | null;
  readonly state: 'sync' | 'device_only' | 'stopped';
  readonly reason:
    | 'private_memory'
    | 'detached'
    | 'moved'
    | 'kept_on_device'
    | null;
  readonly changeable: boolean;
  readonly needsFirstEnable: boolean;
}

export interface LocalMemorySyncState {
  readonly accountId?: string | null;
  readonly availability: LocalMemorySyncAvailability;
  readonly connection: LocalMemorySyncConnection | null;
  readonly settings: LocalMemorySyncSettings | null;
  readonly user: LocalMemorySyncUserScope | null;
  readonly projects: readonly LocalMemorySyncProjectMemory[];
  readonly deviceLabel: string | null;
}

export type LocalMemorySyncControlResult =
  | {
      readonly ok: true;
      readonly state: LocalMemorySyncState;
      readonly refusedNotes?: number;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly state: LocalMemorySyncState;
    };

export interface LocalMemorySyncDocument {
  readonly path: string;
  readonly content: string;
}

export interface LocalMemorySyncMergePreview {
  readonly previewId: string;
  readonly kind: 'upload' | 'merge' | 'keep';
  readonly cloud: readonly LocalMemorySyncDocument[];
  readonly device: readonly LocalMemorySyncDocument[];
  readonly result: readonly LocalMemorySyncDocument[];
  readonly deviceNotes: number;
  readonly keptOnDevice: number;
  readonly skipped: number;
  readonly skippedNotText: number;
  readonly tooLargeAsNotes: number;
}

export type LocalMemorySyncPreviewResult =
  | { readonly ok: true; readonly preview: LocalMemorySyncMergePreview }
  | { readonly ok: false; readonly code: string };

export type LocalMemorySyncConflictReason =
  | 'overlap'
  | 'too_costly'
  | 'too_large';

export interface LocalMemorySyncConflictSummary {
  readonly path: string;
  readonly detectedAt: string;
  readonly reason: LocalMemorySyncConflictReason;
  readonly merged: boolean;
}

export type LocalMemorySyncConflictVersion =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'not_text' };

export interface LocalMemorySyncConflict extends LocalMemorySyncConflictSummary {
  readonly cloud: LocalMemorySyncConflictVersion;
  readonly mine: LocalMemorySyncConflictVersion;
}

export interface LocalMemorySyncRevision {
  readonly revision: number;
  readonly kind:
    | 'consolidation'
    | 'manual_edit'
    | 'import'
    | 'merge'
    | 'restore'
    | 'migration';
  readonly committedAt: string;
  readonly author:
    | { readonly kind: 'computer'; readonly name: string }
    | { readonly kind: 'cloud' }
    | { readonly kind: 'web' };
  readonly changedDocuments: number;
  readonly consumedNotes: number;
  readonly restoredFromRevision: number | null;
}

export type LocalMemorySyncHistoryResult =
  | {
      readonly ok: true;
      readonly revisions: readonly LocalMemorySyncRevision[];
      readonly nextBefore: number | null;
      readonly currentRevision: number;
    }
  | { readonly ok: false; readonly code: string };

export interface LocalMemorySyncClient {
  state(): Promise<LocalMemorySyncState>;
  watch(onChange: (state: LocalMemorySyncState) => void): () => void;
  updateSettings(
    patch: LocalMemorySyncSettingsPatch,
    accountId: string | null,
  ): Promise<LocalMemorySyncControlResult>;
  previewMerge(workspaceId?: string): Promise<LocalMemorySyncPreviewResult>;
  applyMerge(
    previewId: string,
    workspaceId?: string,
  ): Promise<LocalMemorySyncControlResult>;
  setProjectMemory?(
    workspaceId: string,
    keepOnThisComputer: boolean,
    accountId: string | null,
  ): Promise<LocalMemorySyncControlResult>;
  readConflict(path: string): Promise<LocalMemorySyncConflict | null>;
  settleConflict(
    path: string,
    action: 'restore' | 'dismiss',
    accountId: string | null,
  ): Promise<LocalMemorySyncControlResult>;
  history(before: number | null): Promise<LocalMemorySyncHistoryResult>;
  restore(
    revision: number,
    accountId: string | null,
  ): Promise<LocalMemorySyncControlResult>;
  deleteFromCloud(
    accountId: string | null,
  ): Promise<LocalMemorySyncControlResult>;
}

export interface LocalMemoryNotice {
  readonly message: string;
  readonly tone?: 'success' | 'error';
  readonly action?: { readonly label: string; readonly run: () => void };
}

export type LocalMemoryNotify = (notice: LocalMemoryNotice) => void;
