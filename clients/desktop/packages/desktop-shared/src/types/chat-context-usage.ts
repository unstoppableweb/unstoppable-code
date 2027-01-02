export interface ChatContextUsageCategory {
  name: string;
  tokens: number;
  kind: 'used' | 'free' | 'buffer' | 'deferred';
}

export interface ChatContextUsageBreakdown {
  categories: ChatContextUsageCategory[];
  totalTokens: number;
  maxTokens: number;
  percentage: number;
}

export interface ChatContextUsageRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}
