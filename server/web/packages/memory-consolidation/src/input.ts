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
  /** Complete host snapshot for link checks, including topics omitted from the prompt. */
  allTopicFiles?: NonNullable<ConsolidationOutput['topicFiles']>;
  linkHealth?: MemoryLinkHealth;
  inputHash: string;
  indexWithinLimits: boolean;
  // When usage tracking started for this scope, or null when the usage
  // store is absent or unreadable. Pruning treats null as "usage unknown"
  // and never removes content on it.
  usageTrackingSince: string | null;
  /**
   * The token budget the host selected files under (CAN-10328). A run checks
   * every prompt against it before calling the model and sends none that
   * would not fit.
   */
  tokenBudget?: ConsolidationTokenBudget;
}

export interface ConsolidationOutput {
  memoryMd: string;
  topicFiles?: Array<{
    filename: string;
    content: string;
  }>;
}

/**
 * Nothing to consolidate: no pending note or import was selected and the
 * index is within its limits. Files the budgets left out do not count: with
 * nothing selected, a model call could consume none of them.
 */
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
