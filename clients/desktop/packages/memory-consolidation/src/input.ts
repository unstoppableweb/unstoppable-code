import type { MemoryLinkHealth } from './link-health';
import type { MemoryImportSourceTool } from './input-budget';
import type { ConsolidationTokenBudget } from './model-budget';

export interface ConsolidationUsageStats {
  usageCount: number;
  citationCount?: number;
  usageSignalCount?: number;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface ConsolidationInputFile {
  fileKey: string;
  filename: string;
  content: string;
  modifiedAt: string;
  usage: ConsolidationUsageStats;
  importMetadata?: ConsolidationImportMetadata;
}

export interface ConsolidationImportMetadata {
  sourceTool: MemoryImportSourceTool;
  originalPath: string;
  sourceFilename: string;
  repo?: string;
  modified: string;
}

export interface ConsolidationInputOmission {
  fileCount: number;
  totalBytes: number;
}

export interface ConsolidationInput {
  memoryMd: string;
  topicFiles: ConsolidationInputFile[];
  inboxFiles: ConsolidationInputFile[];
  importFiles: ConsolidationInputFile[];
  omittedTopicFiles?: ConsolidationInputOmission;
  omittedInboxFiles?: ConsolidationInputOmission;
  omittedImportFiles?: ConsolidationInputOmission;
  allTopicFiles?: NonNullable<ConsolidationOutput['topicFiles']>;
  linkHealth?: MemoryLinkHealth;
  inputHash: string;
  indexWithinLimits: boolean;
  usageTrackingSince: string | null;
  tokenBudget?: ConsolidationTokenBudget;
}

export interface ConsolidationOutput {
  memoryMd: string;
  topicFiles?: Array<{
    filename: string;
    content: string;
  }>;
}

export function isConsolidationInputClean(input: ConsolidationInput): boolean {
  return (
    input.inboxFiles.length === 0 &&
    input.importFiles.length === 0 &&
    input.indexWithinLimits &&
    (input.linkHealth?.unresolvedLinks.length ?? 0) === 0 &&
    (input.linkHealth?.orphanTopics.length ?? 0) === 0 &&
    (input.linkHealth?.pendingRepairCount ?? 0) === 0
  );
}
