export interface MemorySearchRequest {
  organizationExternalId: string;
  query: string;
  lexicalQuery?: string;
  limit?: number;
  debug?: boolean;
}

export interface MemorySearchFact {
  factId?: string;
  factText: string;
  validAt: string | null;
  sourceTurnIds: string[];
}

export interface MemorySearchDiagnostics {
  laneCounts: { vector: number; fts: number; trigram: number; graph?: number };
  rerankUsed: boolean;
  topRerankScore: number | null;
  topCosineScore: number | null;
  gatePassed: boolean;
  latencyMs: number;
}

export interface MemorySearchResponse {
  searchId?: string;
  facts: MemorySearchFact[];
  renderedBlock: string | null;
  diagnostics?: MemorySearchDiagnostics;
}

export const MEMORY_SEARCH_CAPABILITY = 'memorySearch';

export const MEMORY_FEEDBACK_RATINGS = ['like', 'dislike'] as const;
export type MemoryFeedbackRating = (typeof MEMORY_FEEDBACK_RATINGS)[number];

export interface MemoryFeedbackRequest {
  organizationExternalId: string;
  searchId: string;
  factId: string;
  rating?: MemoryFeedbackRating;
  comment?: string;
}

export interface MemoryFactFeedback {
  rating?: MemoryFeedbackRating;
  comment?: string;
  createdAt: string;
}

export interface MemoryFeedbackResponse {
  recorded: boolean;
  feedback?: MemoryFactFeedback;
}

export interface MemoryFeedbackQueryResponse {
  feedback: MemoryFactFeedback | null;
  canSubmit: boolean;
}

export const MEMORY_DELIVERY_OUTCOMES = ['delivered', 'dropped'] as const;
export type MemoryDeliveryOutcome = (typeof MEMORY_DELIVERY_OUTCOMES)[number];

export const MEMORY_DROP_REASONS = [
  'race_timeout',
  'turn_aborted',
  'send_failed',
] as const;
export type MemoryDropReason = (typeof MEMORY_DROP_REASONS)[number];

export const MEMORY_DELIVERY_CLIENT_ELAPSED_MAX_MS = 60_000;
export const MEMORY_DELIVERY_CLIENT_CHAT_ID_MAX_CHARS = 128;

export interface MemoryDeliveredRequest {
  organizationExternalId: string;
  searchId: string;
  outcome?: MemoryDeliveryOutcome;
  dropReason?: MemoryDropReason;
  clientElapsedMs?: number;
  clientChatId?: string;
}

export interface MemoryDeliveredResponse {
  recorded: boolean;
}

export const MEMORY_FEEDBACK_COMMENT_MAX_CHARS = 2000;

export const READ_MEMORY_FILE_KEY_PATTERN =
  /^(?![\s\S]*\.\.)(?:MEMORY\.md|(?:topics|inbox)\/[^/\\]+\.md|(?:inbox\/\.consolidated\/(?![tT][oO][pP][iI][cC]-)|imported\/\.consolidated\/)(?!\.)[^/\\]+\.md)$/;
