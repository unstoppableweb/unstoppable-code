import type { MemoryConsolidationMetrics } from '@canopy/protocol/local-memory';
import type { MemoryConsolidationMeasurement } from '@canopy/protocol/local-memory/metrics';
import {
  MEMORY_SYNC_LIMITS,
  memorySyncJsonBytes,
} from '@canopy/protocol/memory-sync';
import {
  inspectMemoryLinks,
  mergeUnresolvedMemoryLinks,
  repairMemoryLinks,
  type MemoryLinkHealth,
} from './link-health';
import { measureMemoryConsolidation } from './metrics';
import { keepChatHistoryProfile } from './chat-history-profile';
import {
  isConsolidationInputClean,
  type ConsolidationInput,
  type ConsolidationInputFile,
  type ConsolidationInputOmission,
  type ConsolidationOutput,
} from './input';
import {
  clipMemoryIndex,
  indexSizeLabel,
  isMemoryIndexWithinLimits,
} from './memory-index';
import {
  CONSOLIDATION_RESULT_VALIDATION_SCHEMA,
  CONSOLIDATION_SCHEMA,
  compactionWritePolicy,
  consolidationWritePolicy,
  mergeCompactedOutput,
  normalizeAndValidateOutput,
  preservePartialConsolidationSources,
  trackOutputEnvelope,
  type GeneratedConsolidationOutput,
  type TopicWritePolicy,
} from './output';
import {
  estimateConsolidationTokens,
  formatTokenCount,
  type ConsolidationTokenBudget,
} from './model-budget';
import {
  buildCompactionPrompt,
  buildConsolidationPrompt,
  consolidationPromptBaseTokens,
  CONSOLIDATION_SYSTEM_PROMPT,
  projectLinkHealth,
} from './prompt';
import { shouldPruneMemoryFile, stripPrunedIndexLines } from './pruning';
import { topicIdentity, type ScopeTopicInventory } from './topic-identity';

export const INDEX_CLIPPED_NOTICE = 'index-clipped';

const REPAIR_COMMIT_RESERVED_BYTES =
  64 * 1024 + 2 + MEMORY_SYNC_LIMITS.commitConsumedNotesMax * (26 + 3);

function putBytes(path: string, content: string): number {
  return (
    memorySyncJsonBytes({
      op: 'put',
      path,
      content,
      contentHash: '0'.repeat(64),
    }) + 1
  );
}

export interface MemoryConsolidationResult {
  status:
    | 'success'
    | 'partial'
    | 'clean'
    | 'cancelled'
    | 'invalid-output'
    | 'failed';
  inputHash?: string;
  metrics?: MemoryConsolidationMetrics;
  linkHealth?: MemoryLinkHealth;
  reason?: string;
  notice?: typeof INDEX_CLIPPED_NOTICE;
  carriedOver?: { inboxFiles: number; importFiles: number };
  consumedFiles?: number;
  requestFailed?: true;
  budgetRefused?: true;
}

export type MemoryConsolidationOutcome = 'success' | 'failure';

export interface MemoryConsolidationModelRequest {
  purpose: 'consolidation' | 'compaction';
  input: ConsolidationInput;
  systemPrompt: string;
  userMessage: string;
  schema: Record<string, unknown>;
  resultValidationSchema: Record<string, unknown>;
  isResult: (value: unknown) => value is GeneratedConsolidationOutput;
  onResultRejected: (payload: unknown) => void;
}

export interface MemoryConsolidationModelResponse {
  value: unknown;
  settle?: (outcome: MemoryConsolidationOutcome, reason?: string) => void;
}

export interface MemoryConsolidationApplyPlan {
  consolidation: MemoryConsolidationMeasurement;
  output: ConsolidationOutput;
  writesDocuments: boolean;
  consumedInboxFiles: ConsolidationInputFile[];
  consumedImportFiles: ConsolidationInputFile[];
  prunedTopics: ConsolidationInputFile[];
  now: Date;
}

export interface MemoryConsolidationPorts {
  model: (
    request: MemoryConsolidationModelRequest,
  ) => Promise<MemoryConsolidationModelResponse>;
  shouldContinue?: () => boolean | Promise<boolean>;
  listScopeTopics: () => Promise<ScopeTopicInventory>;
  confirmPrunable: (
    candidates: ConsolidationInputFile[],
  ) => Promise<ConsolidationInputFile[]>;
  apply: (
    plan: MemoryConsolidationApplyPlan,
  ) => Promise<boolean | { tree: ConsolidationOutput }>;
  warn: (message: string, code: string) => void;
  now: () => Date;
}

type Settle = (outcome: MemoryConsolidationOutcome, reason?: string) => void;

const NO_STRUCTURED_OUTPUT =
  'Local memory consolidation returned no structured output';

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function once(settle: Settle | undefined): Settle {
  let settled = false;
  return (outcome, reason) => {
    if (settled || settle === undefined) return;
    settled = true;
    settle(outcome, reason);
  };
}

async function canContinue(ports: MemoryConsolidationPorts): Promise<boolean> {
  return ports.shouldContinue ? ports.shouldContinue() : true;
}

async function callModel(
  ports: MemoryConsolidationPorts,
  purpose: MemoryConsolidationModelRequest['purpose'],
  input: ConsolidationInput,
  userMessage: string,
): Promise<{ output: unknown; reason?: string; settle: Settle }> {
  const envelope = trackOutputEnvelope();
  const response = await ports.model({
    purpose,
    input,
    systemPrompt: CONSOLIDATION_SYSTEM_PROMPT,
    userMessage,
    schema: CONSOLIDATION_SCHEMA,
    resultValidationSchema: CONSOLIDATION_RESULT_VALIDATION_SCHEMA,
    isResult: envelope.isResult,
    onResultRejected: (payload) => {
      envelope.isResult(payload);
    },
  });
  const settle = once(response.settle);
  if (response.value === null) {
    settle('failure', envelope.error() ?? NO_STRUCTURED_OUTPUT);
    return { output: null, reason: envelope.error(), settle };
  }
  return { output: response.value, settle };
}

async function fitIndexToLimits(
  input: ConsolidationInput,
  output: ConsolidationOutput,
  runPolicy: TopicWritePolicy,
  ports: MemoryConsolidationPorts,
): Promise<{ output: ConsolidationOutput; clipped: boolean } | null> {
  let candidate = output;
  try {
    const scope = await ports.listScopeTopics();
    const prompt = buildCompactionPrompt(output, [...scope.names]);
    const policy = compactionWritePolicy(runPolicy, output, scope);
    if (!fitsBudget(input, prompt)) {
      throw new Error(
        "the compaction request would not fit the selected model's context window, so it was not sent",
      );
    }
    const compaction = await callModel(ports, 'compaction', input, prompt);
    const validation = normalizeAndValidateOutput(compaction.output, policy);
    if (validation.output && validation.diagnostics.length === 0) {
      candidate = keepChatHistoryProfile(
        input.memoryMd,
        mergeCompactedOutput(output, validation.output),
      );
      compaction.settle('success');
    } else {
      const reason = validation.diagnostics.join('; ') || 'no compacted output';
      compaction.settle('failure', reason);
      ports.warn(
        `Local memory index compaction output rejected: ${reason}`,
        'LOCAL_MEMORY_CONSOLIDATION_COMPACTION_REJECTED',
      );
    }
  } catch (error) {
    ports.warn(
      `Local memory index compaction failed: ${errorMessage(error)}`,
      'LOCAL_MEMORY_CONSOLIDATION_COMPACTION_FAILED',
    );
  }
  if (isMemoryIndexWithinLimits(candidate.memoryMd)) {
    return { output: candidate, clipped: false };
  }
  const memoryMd = clipMemoryIndex(candidate.memoryMd);
  if (memoryMd.trim().length === 0) return null;
  ports.warn(
    `Local memory consolidation cut MEMORY.md from ${indexSizeLabel(candidate.memoryMd)} to ${indexSizeLabel(memoryMd)} after compaction`,
    'LOCAL_MEMORY_CONSOLIDATION_INDEX_CLIPPED',
  );
  return { output: { ...candidate, memoryMd }, clipped: true };
}

function warnAboutOmission(
  omission: ConsolidationInputOmission | undefined,
  label: string,
  code: string,
  ports: MemoryConsolidationPorts,
): void {
  if (!omission || omission.fileCount === 0) return;
  const fileNoun = omission.fileCount === 1 ? 'file' : 'files';
  const kilobytes = Math.ceil(omission.totalBytes / 1024);
  ports.warn(
    `Local memory consolidation classified the scope clean while ${omission.fileCount} ${label} ${fileNoun} (${kilobytes} KB) over the input budget remain pending`,
    code,
  );
}

function warnAboutCleanOmission(
  input: ConsolidationInput,
  ports: MemoryConsolidationPorts,
): void {
  warnAboutOmission(
    input.omittedInboxFiles,
    'inbox',
    'LOCAL_MEMORY_CONSOLIDATION_INBOX_OMITTED',
    ports,
  );
  warnAboutOmission(
    input.omittedImportFiles,
    'imported',
    'LOCAL_MEMORY_CONSOLIDATION_IMPORT_OMITTED',
    ports,
  );
}

function pruneCandidates(
  input: ConsolidationInput,
  output: ConsolidationOutput,
  now: Date,
): ConsolidationInputFile[] {
  const writtenTopics = new Set(
    (output.topicFiles ?? []).map((topic) => topicIdentity(topic.filename)),
  );
  const orphans = new Set(
    (
      input.linkHealth ??
      inspectMemoryLinks({
        memoryMd: input.memoryMd,
        topicFiles: input.allTopicFiles ?? input.topicFiles,
      })
    ).orphanTopics.map(topicIdentity),
  );
  const proposedTopics = new Map(
    (input.allTopicFiles ?? input.topicFiles).map((topic) => [
      topicIdentity(topic.filename),
      topic,
    ]),
  );
  for (const topic of output.topicFiles ?? [])
    proposedTopics.set(topicIdentity(topic.filename), topic);
  for (const filename of inspectMemoryLinks({
    memoryMd: output.memoryMd,
    topicFiles: Array.from(proposedTopics.values()),
  }).orphanTopics)
    orphans.add(topicIdentity(filename));
  return input.topicFiles.filter(
    (file) =>
      !orphans.has(topicIdentity(file.filename)) &&
      !writtenTopics.has(topicIdentity(file.filename)) &&
      shouldPruneMemoryFile({
        fileKey: file.fileKey,
        usageCount: file.usage.usageCount,
        createdAt: file.usage.createdAt,
        modifiedAt: file.modifiedAt,
        trackingSince: input.usageTrackingSince,
        now,
      }),
  );
}

function windowLabel(budget: ConsolidationTokenBudget): string {
  const size = `${formatTokenCount(budget.contextWindowTokens)}-token context window`;
  if (budget.reportedContextWindowTokens !== undefined)
    return `the ${formatTokenCount(budget.contextWindowTokens)}-token budget set after an earlier request to the selected model failed (its window is ${formatTokenCount(budget.reportedContextWindowTokens)} tokens)`;
  return budget.contextWindowKnown
    ? `the selected model's ${size}`
    : `the ${size} assumed for the selected model`;
}

const LARGER_WINDOW =
  'Choose a model with a larger context window for the Memory row in Settings > Models.';

export function consolidationBudgetProblem(
  input: ConsolidationInput,
): string | null {
  const budget = input.tokenBudget;
  if (budget === undefined) return null;
  const pending =
    (input.omittedInboxFiles?.fileCount ?? 0) +
    (input.omittedImportFiles?.fileCount ?? 0);
  if (consolidationPromptBaseTokens(input) > budget.promptTokens) {
    return consolidationPromptBaseTokens({ ...input, memoryMd: '' }) <=
      budget.promptTokens
      ? `the memory index is too large for ${windowLabel(budget)}. To shorten it, open Your memories in Settings > Memory and edit the index. Or choose a model with a larger context window for the Memory row in Settings > Models.`
      : `${windowLabel(budget)} is too small. ${LARGER_WINDOW}`;
  }
  if (
    estimateConsolidationTokens(buildConsolidationPrompt(input)) >
    budget.promptTokens
  ) {
    return `the input is larger than ${windowLabel(budget)} allows. ${LARGER_WINDOW}`;
  }
  if (
    input.inboxFiles.length === 0 &&
    input.importFiles.length === 0 &&
    pending > 0
  ) {
    const count =
      pending === 1
        ? 'a pending note or import is'
        : `${pending} pending notes or imports are`;
    return `${count} too large for ${windowLabel(budget)}. ${LARGER_WINDOW}`;
  }
  return null;
}

function fitsBudget(input: ConsolidationInput, userMessage: string): boolean {
  return (
    input.tokenBudget === undefined ||
    estimateConsolidationTokens(userMessage) <= input.tokenBudget.promptTokens
  );
}

export async function runMemoryConsolidation(
  input: ConsolidationInput,
  ports: MemoryConsolidationPorts,
): Promise<MemoryConsolidationResult> {
  input = {
    ...input,
    linkHealth:
      input.linkHealth ??
      inspectMemoryLinks({
        memoryMd: input.memoryMd,
        topicFiles: input.allTopicFiles ?? input.topicFiles,
      }),
  };
  const clean = isConsolidationInputClean(input);
  const carried =
    (input.omittedInboxFiles?.fileCount ?? 0) +
    (input.omittedImportFiles?.fileCount ?? 0);
  const budgetProblem =
    clean && carried === 0 ? null : consolidationBudgetProblem(input);
  if (budgetProblem !== null) {
    ports.warn(budgetProblem, 'LOCAL_MEMORY_CONSOLIDATION_OVER_BUDGET');
    return {
      status: 'failed',
      inputHash: input.inputHash,
      reason: budgetProblem,
      budgetRefused: true,
    };
  }
  if (clean) {
    warnAboutCleanOmission(input, ports);
    return { status: 'clean', inputHash: input.inputHash };
  }
  if (!(await canContinue(ports))) {
    return { status: 'cancelled', inputHash: input.inputHash };
  }

  const presentedPairs = new Set(
    projectLinkHealth(input).unresolvedLinks.map(({ source, target }) =>
      JSON.stringify([source, target]),
    ),
  );
  let generated: unknown = null;
  let generationReason: string | undefined;
  let settle: Settle = once(undefined);
  try {
    const generation = await callModel(
      ports,
      'consolidation',
      input,
      buildConsolidationPrompt(input),
    );
    generated = generation.output;
    generationReason = generation.reason;
    settle = generation.settle;
  } catch (error) {
    const reason = errorMessage(error);
    ports.warn(reason, 'LOCAL_MEMORY_CONSOLIDATION_FAILED');
    return {
      status: 'failed',
      inputHash: input.inputHash,
      reason,
      ...(isAbort(error) ? {} : { requestFailed: true as const }),
    };
  }
  let writePolicy: TopicWritePolicy;
  try {
    writePolicy = consolidationWritePolicy(
      input,
      await ports.listScopeTopics(),
    );
  } catch (error) {
    settle('failure', errorMessage(error));
    throw error;
  }
  const validation = normalizeAndValidateOutput(generated, writePolicy);
  let output = validation.output;
  const diagnostics = validation.diagnostics;
  if (!output) {
    const reason = generationReason ?? diagnostics.join('; ');
    settle('failure', reason);
    ports.warn(reason, 'LOCAL_MEMORY_CONSOLIDATION_INVALID_OUTPUT');
    return { status: 'invalid-output', inputHash: input.inputHash, reason };
  }
  output = keepChatHistoryProfile(input.memoryMd, output);
  let indexClipped = false;
  const partial = diagnostics.length > 0;
  if (!partial && !isMemoryIndexWithinLimits(output.memoryMd)) {
    if (!(await canContinue(ports))) {
      settle(
        'failure',
        'Local memory consolidation was cancelled before compacting the index',
      );
      return { status: 'cancelled', inputHash: input.inputHash };
    }
    const fitted = await fitIndexToLimits(input, output, writePolicy, ports);
    if (fitted === null) {
      const reason = 'memoryMd: empty after clipping to index limits';
      settle('failure', reason);
      return { status: 'invalid-output', inputHash: input.inputHash, reason };
    }
    output = fitted.output;
    indexClipped = fitted.clipped;
  }
  if (!(await canContinue(ports))) {
    settle(
      'failure',
      'Local memory consolidation was cancelled before applying output',
    );
    return { status: 'cancelled', inputHash: input.inputHash };
  }

  let metrics: MemoryConsolidationMetrics | undefined;
  let linkHealth: MemoryLinkHealth | undefined;
  let consumedFiles = 0;
  try {
    const existingNames = (await ports.listScopeTopics()).names;
    if (partial)
      output = preservePartialConsolidationSources(
        input,
        output,
        existingNames,
      );
    const now = ports.now();
    const prunedTopics = await ports.confirmPrunable(
      partial ? [] : pruneCandidates(input, output, now),
    );
    const before = {
      memoryMd: input.memoryMd,
      topicFiles: input.allTopicFiles ?? input.topicFiles,
    };
    const topics = new Map(
      before.topicFiles.map((topic) => [topicIdentity(topic.filename), topic]),
    );
    for (const topic of output.topicFiles ?? [])
      topics.set(topicIdentity(topic.filename), topic);
    for (const topic of prunedTopics)
      topics.delete(topicIdentity(topic.filename));
    const repairInput = {
      memoryMd: stripPrunedIndexLines(output.memoryMd, prunedTopics),
      topicFiles: Array.from(topics.values()),
    };
    const repaired = partial
      ? {
          tree: repairInput,
          health: inspectMemoryLinks(repairInput),
          repairedLinkCounts: new Map<string, number>(),
        }
      : repairMemoryLinks(repairInput);
    if (!partial && !isMemoryIndexWithinLimits(repaired.tree.memoryMd)) {
      const reason = 'memoryMd: link repair exceeds index limits';
      settle('failure', reason);
      return { status: 'invalid-output', inputHash: input.inputHash, reason };
    }
    if (!partial && repaired.tree.memoryMd.trim().length === 0) {
      const reason = 'memoryMd: empty after repairing or clipping index';
      settle('failure', reason);
      return { status: 'invalid-output', inputHash: input.inputHash, reason };
    }
    const changed = new Set(
      (output.topicFiles ?? []).map((topic) => topicIdentity(topic.filename)),
    );
    const originals = new Map(
      before.topicFiles.map((topic) => [
        topicIdentity(topic.filename),
        topic.content,
      ]),
    );
    const requiredTopics = (repaired.tree.topicFiles ?? []).filter((topic) =>
      changed.has(topicIdentity(topic.filename)),
    );
    let bytes =
      REPAIR_COMMIT_RESERVED_BYTES +
      2 +
      putBytes('MEMORY.md', repaired.tree.memoryMd) +
      requiredTopics.reduce(
        (sum, topic) =>
          sum + putBytes(`topics/${topic.filename}`, topic.content),
        0,
      ) +
      prunedTopics.reduce(
        (sum, topic) =>
          sum + memorySyncJsonBytes({ op: 'delete', path: topic.fileKey }) + 1,
        0,
      );
    let changes = 1 + requiredTopics.length + prunedTopics.length;
    if (
      bytes > MEMORY_SYNC_LIMITS.commitRequestMaxBytes ||
      changes > MEMORY_SYNC_LIMITS.commitChangesMax ||
      requiredTopics.some(
        (topic) =>
          new TextEncoder().encode(topic.content).length >
          MEMORY_SYNC_LIMITS.documentMaxBytes,
      )
    ) {
      const reason =
        'Consolidation output exceeds the serialized commit budget';
      settle('failure', reason);
      return { status: 'invalid-output', inputHash: input.inputHash, reason };
    }
    const writes = [...requiredTopics];
    let appliedRepairs = repaired.repairedLinkCounts.get('MEMORY.md') ?? 0;
    repaired.tree.topicFiles = (repaired.tree.topicFiles ?? []).map((topic) => {
      const identity = topicIdentity(topic.filename);
      if (!changed.has(identity) && originals.get(identity) !== topic.content) {
        const cost = putBytes(`topics/${topic.filename}`, topic.content);
        if (
          bytes + cost > MEMORY_SYNC_LIMITS.commitRequestMaxBytes ||
          changes + 1 > MEMORY_SYNC_LIMITS.commitChangesMax ||
          new TextEncoder().encode(topic.content).length >
            MEMORY_SYNC_LIMITS.documentMaxBytes
        ) {
          return {
            ...topic,
            content: originals.get(identity) ?? topic.content,
          };
        }
        bytes += cost;
        changes += 1;
        writes.push(topic);
      }
      appliedRepairs +=
        repaired.repairedLinkCounts.get(`topics/${topic.filename}`) ?? 0;
      return topic;
    });
    const prunedOutput: ConsolidationOutput = {
      memoryMd: repaired.tree.memoryMd,
      topicFiles: writes,
    };
    const inputBytes = partial
      ? 0
      : [...input.inboxFiles, ...input.importFiles].reduce(
          (sum, file) => sum + new TextEncoder().encode(file.content).length,
          0,
        );
    const carriedLinks = (input.linkHealth?.unresolvedLinks ?? []).filter(
      ({ source, target }) =>
        partial || !presentedPairs.has(JSON.stringify([source, target])),
    );
    const plannedHealth = inspectMemoryLinks(repaired.tree);
    const pendingLinks = mergeUnresolvedMemoryLinks(
      carriedLinks,
      repaired.health.unresolvedLinks,
      plannedHealth.unresolvedLinks,
    );
    const plannedMetrics = measureMemoryConsolidation(
      before,
      repaired.tree,
      inputBytes,
      appliedRepairs,
      pendingLinks.length,
    );
    consumedFiles = partial
      ? 0
      : input.inboxFiles.length + input.importFiles.length;
    const applied = await ports.apply({
      consolidation: {
        result: partial ? 'partial' : 'success',
        metrics: plannedMetrics,
      },
      output: prunedOutput,
      writesDocuments:
        !partial ||
        prunedOutput.memoryMd !== input.memoryMd ||
        (prunedOutput.topicFiles?.length ?? 0) > 0,
      consumedInboxFiles: partial ? [] : input.inboxFiles,
      consumedImportFiles: partial ? [] : input.importFiles,
      prunedTopics,
      now,
    });
    if (!applied) {
      settle('failure', 'Memory was edited before consolidation completed');
      return { status: 'cancelled', inputHash: input.inputHash };
    }
    const appliedTree = applied === true ? repaired.tree : applied.tree;
    const appliedHealth =
      applied === true ? plannedHealth : inspectMemoryLinks(appliedTree);
    linkHealth = {
      ...appliedHealth,
      unresolvedLinks: mergeUnresolvedMemoryLinks(
        carriedLinks,
        repaired.health.unresolvedLinks,
        appliedHealth.unresolvedLinks,
      ),
    };
    metrics =
      applied === true
        ? plannedMetrics
        : measureMemoryConsolidation(
            before,
            appliedTree,
            inputBytes,
            appliedRepairs,
            linkHealth.unresolvedLinks.length,
          );
  } catch (error) {
    settle('failure', errorMessage(error));
    throw error;
  }

  if (partial) {
    const reason = `Partial consolidation: ${diagnostics.join('; ')}. Original memories and source notes retained for retry.`;
    settle('failure', reason);
    ports.warn(reason, 'LOCAL_MEMORY_CONSOLIDATION_PARTIAL_OUTPUT');
    return {
      status: 'partial',
      inputHash: input.inputHash,
      reason,
      metrics,
      linkHealth,
    };
  }
  settle('success');
  return {
    status: 'success',
    inputHash: input.inputHash,
    metrics,
    linkHealth,
    ...(indexClipped ? { notice: INDEX_CLIPPED_NOTICE } : {}),
    carriedOver: {
      inboxFiles: input.omittedInboxFiles?.fileCount ?? 0,
      importFiles: input.omittedImportFiles?.fileCount ?? 0,
    },
    consumedFiles,
  };
}
