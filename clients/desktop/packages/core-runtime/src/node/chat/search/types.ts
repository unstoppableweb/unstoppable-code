export type { TrackedPlanReviewStatus } from '../../../plans/tracked-plan-records';
import type { TrackedPlanReviewStatus } from '../../../plans/tracked-plan-records';

export type ChatSearchSource =
  | 'live'
  | 'worktree-archive'
  | 'cowork-archive'
  | 'archived-container'
  | 'plan';

export type ChatSearchDocumentKind =
  | 'chat'
  | 'chat-child'
  | 'plan'
  | 'archived-container';

export interface ChatSearchChildLocator {
  delegationId: string;
  runGeneration: number;
}

export interface ChatSearchCatalogEntry {
  docId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  source: ChatSearchSource;
  documentKind?: ChatSearchDocumentKind;
  childLocator?: ChatSearchChildLocator;
  title: string;
  description?: string | null;
  providerType?: string | null;
  updatedAt: number;
  archivedAt?: number | null;
  expiresAt?: number | null;
  messageCount: number;
  reviewStatus?: TrackedPlanReviewStatus | null;
}

export interface ChatSearchCatalogResponse {
  entries: ChatSearchCatalogEntry[];
}

export interface ChatSearchScopeHint {
  linkedPersonalWorkspaceIds?: string[];
}

export interface ChatSearchCatalogRequest extends ChatSearchScopeHint {
  chatIds?: readonly string[];
}

export interface ChatSearchQueryRequest extends ChatSearchScopeHint {
  query: string;
  limit?: number;
  projectId?: string;
}

export interface ChatSearchMatchRange {
  start: number;
  end: number;
}

export interface ChatSearchResult extends ChatSearchCatalogEntry {
  snippet: string;
  matchRanges: ChatSearchMatchRange[];
}

export interface ChatSearchQueryResponse {
  results: ChatSearchResult[];
}

export interface ChatSearchApi {
  catalog(
    request?: ChatSearchCatalogRequest,
  ): Promise<ChatSearchCatalogResponse>;
  query(req: ChatSearchQueryRequest): Promise<ChatSearchQueryResponse>;
  onUpdated(cb: () => void): () => void;
}
