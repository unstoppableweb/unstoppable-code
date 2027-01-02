import type { BotId } from '@canopy/protocol/chat-targets';
import type { MemoryConsolidationMetrics } from '@canopy/protocol/local-memory';
export interface MemorySource {
  provider: string;
  chatId: string;
  sessionId?: string;
}

export interface SearchHit {
  fileKey: string;
  scope: LocalMemoryScopeRequest['scope'];
  snippet: string;
  heading?: string;
  archived?: boolean;
  savedAt?: string;
}

export type LocalMemoryScopeRequest =
  | { scope: 'user' }
  | { scope: 'workspace'; workspaceId: string }
  | { scope: 'bot'; botId: BotId };

export interface LocalMemoryFileSummary {
  fileKey: string;
  kind: 'index' | 'topic' | 'inbox';
  modifiedAt: string;
  sizeBytes: number;
  title?: string;
  excerpt?: string;
  source?: { provider: string; chatId: string };
  deviceLabel?: string;
  usageCount?: number;
}

export interface LocalMemoryItem {
  id: string;
  kind: 'heading' | 'list-item' | 'paragraph' | 'code' | 'block';
  text: string;
  level?: number;
  children: LocalMemoryItem[];
}

export interface LocalMemoryDocument {
  fileKey: string;
  revision: string;
  items: LocalMemoryItem[];
  markdown?: string;
}

export type LocalMemoryReadRequest = LocalMemoryScopeRequest & {
  fileKey: string;
};
export type LocalMemoryDeleteRequest = LocalMemoryReadRequest & {
  itemId: string;
  revision: string;
};
export type LocalMemoryUpdateRequest = LocalMemoryDeleteRequest & {
  text: string;
};
export type LocalMemoryDeleteFileRequest = LocalMemoryReadRequest & {
  revision: string;
};
export type LocalMemoryUpdateFileRequest = LocalMemoryDeleteFileRequest & {
  title?: string;
  body: string;
};

export type LocalMemoryConsolidationResult =
  | 'success'
  | 'skipped'
  | 'failed'
  | 'cancelled';

export interface LocalMemoryConsolidationStatus {
  pendingNotes: number;
  metrics?: MemoryConsolidationMetrics | null;
  running: boolean;
  rebuilding: boolean;
  lastRunAt: string | null;
  lastResult: LocalMemoryConsolidationResult | null;
  lastReason: string | null;
  lastConsolidatedAt: string | null;
}

export interface LocalMemoryRebuildResult {
  status: 'completed' | 'stopped' | 'failed' | 'skipped';
  reason?: string;
  snapshotId: string | null;
  restoredInboxNotes: number;
  restoredImports: number;
  runs: number;
}

export interface LocalMemoryRebuildResponse {
  rebuild: LocalMemoryRebuildResult;
  status: LocalMemoryConsolidationStatus;
}

export type LocalMemorySnapshotReason =
  | 'consolidation'
  | 'rebuild'
  | 'restore'
  | 'sync';

export interface LocalMemorySnapshotSummary {
  id: string;
  createdAt: string;
  reason: LocalMemorySnapshotReason;
  topicCount: number;
}

export {
  LOCAL_MEMORY_FULL_SENTENCE_REASONS,
  LOCAL_MEMORY_MODEL_BLOCKED_MESSAGE,
  LOCAL_MEMORY_MODEL_UNAVAILABLE_MESSAGE,
} from '@canopy/protocol/local-memory';
