import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AUTOMATION_RUN_ARCHIVE_DEFAULT_PAGE_SIZE,
  AUTOMATION_RUN_ARCHIVE_MAX_PAGE_SIZE,
  type CoreAutomationRunListParams,
  type CoreAutomationRunListResult,
  type CoreAutomationRunRecord,
} from '@canopy/protocol/canopy-core';
import {
  AutomationRunArchiveWriter,
  parseAutomationRunArchiveLines,
  foldAutomationRunArchiveRecords,
} from './run-archive-writer';
export {
  ARCHIVE_MAX_RUNS_PER_ACTIVITY,
  isAutomationRunArchiveRecord,
} from './run-archive-writer';

export class AutomationRunArchiveCursorError extends Error {
  readonly kind: 'invalid' | 'expired';

  constructor(kind: 'invalid' | 'expired', message: string) {
    super(message);
    this.name = 'AutomationRunArchiveCursorError';
    this.kind = kind;
  }
}

export function automationRunArchiveFilePath(
  dataRoot: string,
  activityId: string,
): string {
  if (!/^[A-Za-z0-9_-]+$/.test(activityId)) {
    throw new Error('Invalid automation activity id');
  }
  return join(dataRoot, 'automation-runs', `${activityId}.jsonl`);
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function projectOptionalTarget(
  target: CoreAutomationRunRecord['target'],
): CoreAutomationRunRecord['target'] {
  if (target === undefined) return undefined;
  return {
    ...(target.workspaceId !== undefined
      ? { workspaceId: target.workspaceId }
      : {}),
    ...(target.worktreeId !== undefined
      ? { worktreeId: target.worktreeId }
      : {}),
    ...(target.chatId !== undefined ? { chatId: target.chatId } : {}),
    ...(target.repoId !== undefined ? { repoId: target.repoId } : {}),
  };
}

function projectOptionalResult(
  result: CoreAutomationRunRecord['result'],
): CoreAutomationRunRecord['result'] {
  if (result === undefined) return undefined;
  return {
    ...(result.appAdvisorChatId !== undefined
      ? { appAdvisorChatId: result.appAdvisorChatId }
      : {}),
    ...(result.standaloneChatId !== undefined
      ? { standaloneChatId: result.standaloneChatId }
      : {}),
    ...(result.projectId !== undefined ? { projectId: result.projectId } : {}),
    ...(result.worktreeId !== undefined
      ? { worktreeId: result.worktreeId }
      : {}),
    ...(result.chatId !== undefined ? { chatId: result.chatId } : {}),
    ...(result.userMessageId !== undefined
      ? { userMessageId: result.userMessageId }
      : {}),
    ...(result.pipelineExecutionId !== undefined
      ? { pipelineExecutionId: result.pipelineExecutionId }
      : {}),
  };
}

/**
 * Projects a validated record onto only the fields known to the strict
 * protocol schema so additive fields from newer builds survive downgrades.
 */
function projectAutomationRunRecord(
  record: CoreAutomationRunRecord,
): CoreAutomationRunRecord {
  const target = projectOptionalTarget(record.target);
  const result = projectOptionalResult(record.result);
  return {
    ...(record.executionContext !== undefined
      ? { executionContext: record.executionContext }
      : {}),
    id: record.id,
    activityId: record.activityId,
    activityName: record.activityName,
    scheduledFor: record.scheduledFor,
    manual: record.manual,
    ...(record.trigger !== undefined ? { trigger: record.trigger } : {}),
    ...(record.executionLocation !== undefined
      ? { executionLocation: record.executionLocation }
      : {}),
    status: record.status,
    startedAt: record.startedAt,
    ...(record.completedAt !== undefined
      ? { completedAt: record.completedAt }
      : {}),
    ...(record.durationMs !== undefined
      ? { durationMs: record.durationMs }
      : {}),
    ...(record.recovered !== undefined ? { recovered: record.recovered } : {}),
    ...(record.usageResumeRevision !== undefined
      ? { usageResumeRevision: record.usageResumeRevision }
      : {}),
    ...(record.cancellable !== undefined
      ? { cancellable: record.cancellable }
      : {}),
    ...(target !== undefined ? { target } : {}),
    ...(record.ifCommandOutput !== undefined
      ? { ifCommandOutput: record.ifCommandOutput }
      : {}),
    ...(record.ifCommandError !== undefined
      ? { ifCommandError: record.ifCommandError }
      : {}),
    ...(record.omittedCount !== undefined
      ? { omittedCount: record.omittedCount }
      : {}),
    ...(record.missedOccurrencesTruncated !== undefined
      ? { missedOccurrencesTruncated: record.missedOccurrencesTruncated }
      : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
    ...(record.failureReason !== undefined
      ? { failureReason: record.failureReason }
      : {}),
    ...(result !== undefined ? { result } : {}),
    ...(record.skipReason !== undefined
      ? { skipReason: record.skipReason }
      : {}),
    ...(record.idempotencyKey !== undefined
      ? { idempotencyKey: record.idempotencyKey }
      : {}),
    ...(record.idempotencyScope !== undefined
      ? { idempotencyScope: record.idempotencyScope }
      : {}),
  };
}

function encodeCursor(run: CoreAutomationRunRecord): string {
  return Buffer.from(JSON.stringify([run.startedAt, run.id])).toString(
    'base64url',
  );
}

function decodeCursor(cursor: string): [string, string] {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string'
    ) {
      return [value[0], value[1]];
    }
  } catch {
    // Fall through to the stable public error below.
  }
  throw new AutomationRunArchiveCursorError(
    'invalid',
    'Invalid automation run history cursor.',
  );
}

export async function readAutomationRunArchiveFromFile(
  filePath: string,
  options: Omit<CoreAutomationRunListParams, 'activityId' | '_meta'> = {},
): Promise<CoreAutomationRunListResult> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) {
      return { runs: [], nextCursor: null, totalCount: 0 };
    }
    throw error;
  }
  let runs = foldAutomationRunArchiveRecords(
    parseAutomationRunArchiveLines(raw),
  );
  if (options.statuses?.length) {
    const statuses = new Set(options.statuses);
    runs = runs.filter((run) => statuses.has(run.status));
  }
  if (options.triggers?.length) {
    const triggers = new Set(options.triggers);
    runs = runs.filter((run) =>
      triggers.has(run.trigger ?? (run.manual ? 'manual' : 'scheduled')),
    );
  }
  const totalCount = runs.length;
  let start = 0;
  if (options.cursor) {
    const [startedAt, id] = decodeCursor(options.cursor);
    const index = runs.findIndex(
      (run) => run.startedAt === startedAt && run.id === id,
    );
    if (index === -1) {
      throw new AutomationRunArchiveCursorError(
        'expired',
        'Automation run history cursor expired.',
      );
    }
    start = index + 1;
  }
  const limit = Math.min(
    options.limit ?? AUTOMATION_RUN_ARCHIVE_DEFAULT_PAGE_SIZE,
    AUTOMATION_RUN_ARCHIVE_MAX_PAGE_SIZE,
  );
  const page = runs.slice(start, start + limit);
  const hasMore = start + page.length < runs.length;
  const lastRun = page[page.length - 1];
  return {
    runs: page.map(projectAutomationRunRecord),
    nextCursor: hasMore && lastRun ? encodeCursor(lastRun) : null,
    totalCount,
  };
}

/** Read-only page reader over `<dataRoot>/automation-runs/<activityId>.jsonl`. */
export async function readAutomationRunArchivePage(
  dataRoot: string,
  request: Omit<CoreAutomationRunListParams, '_meta'>,
): Promise<CoreAutomationRunListResult> {
  return readAutomationRunArchiveFromFile(
    automationRunArchiveFilePath(dataRoot, request.activityId),
    {
      ...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
      ...(request.statuses !== undefined ? { statuses: request.statuses } : {}),
      ...(request.triggers !== undefined ? { triggers: request.triggers } : {}),
    },
  );
}

/** Full archive handle for hosts that retain local read ownership. */
export class AutomationRunArchive extends AutomationRunArchiveWriter {
  async readRuns(
    activityId: string,
    options: Omit<CoreAutomationRunListParams, 'activityId' | '_meta'> = {},
  ): Promise<CoreAutomationRunListResult> {
    await this.waitForPendingWrites(activityId);
    return readAutomationRunArchiveFromFile(
      this.resolveFilePath(activityId),
      options,
    );
  }
}
