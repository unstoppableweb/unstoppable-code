import * as path from 'node:path';

import {
  WORKER_CODE_GRAPH_BUILD_WARNING_LIMITS,
  WORKER_CODE_GRAPH_QUEUE_MAX_ITEMS,
  type WorkerCodeGraphBuildFailure,
  type WorkerCodeGraphBuildParams,
  type WorkerCodeGraphBuildQueue,
  type WorkerCodeGraphBuildResult,
  type WorkerCodeGraphQueueItem,
} from '@canopy/protocol/canopy-core';

import type { CanopyOperationError } from '../../runtime/errors';
import {
  codeGraphBuildCanceledError,
  codeGraphBuildFailedError,
  codeGraphBuildTimedOutError,
  codeGraphUnavailableError,
  type CodeGraphBuildQueueWorker,
} from './worker-code-graph-builds';

export interface CodeGraphSchedulerQueueEntry {
  readonly id: string;
  readonly scope: string;
  readonly workspaceIds: readonly string[];
  readonly workspaceLabel?: string;
  readonly worktreeId?: string;
  readonly repositoryId?: string;
  readonly label?: string;
  readonly trigger: string;
  readonly queuedAt: number;
  readonly startedAt: number | null;
  readonly status: WorkerCodeGraphQueueItem['state'];
  readonly reorderable: boolean;
  readonly priority: WorkerCodeGraphQueueItem['priority'];
}

export interface CodeGraphSchedulerQueue {
  build(
    graphScope: WorkerCodeGraphBuildParams['graphScope'],
  ): Promise<WorkerCodeGraphBuildResult>;
  queueStatus(): {
    readonly revision: number;
    readonly entries: readonly CodeGraphSchedulerQueueEntry[];
  };
  reorderQueue(request: {
    revision: number;
    orderedQueuedEntryIds: string[];
  }): { revision: number } | { ok: false; code: string; message: string };
  cancelQueueItem(
    queueItemId: string,
  ): Promise<WorkerCodeGraphQueueItem['state'] | null>;
  cancelWorktree(workspaceId: string, worktreeId: string): Promise<number>;
}

const LABEL_MAX_LENGTH = 512;
const TRIGGER_MAX_LENGTH = 128;

function nullableLabel(value: string | undefined): string | null {
  return value === undefined ? null : value.slice(0, LABEL_MAX_LENGTH);
}

function queueItem(
  entry: CodeGraphSchedulerQueueEntry,
  now: number,
): WorkerCodeGraphQueueItem {
  return {
    queueItemId: entry.id,
    graphScope: entry.scope === 'worktree' ? 'worktree' : 'workspace_base',
    workspaceIds: [...entry.workspaceIds],
    worktreeId: entry.worktreeId ?? null,
    repositoryId: entry.repositoryId ?? null,
    workspaceLabel: nullableLabel(entry.workspaceLabel),
    label: nullableLabel(entry.label),
    trigger: entry.trigger.slice(0, TRIGGER_MAX_LENGTH) || 'unspecified',
    priority: entry.priority,
    state: entry.status,
    reorderable: entry.reorderable,
    enqueuedAt: new Date(entry.queuedAt).toISOString(),
    startedAt:
      entry.startedAt === null ? null : new Date(entry.startedAt).toISOString(),
    timing: {
      queueWaitMs: Math.max(0, (entry.startedAt ?? now) - entry.queuedAt),
      runningMs:
        entry.startedAt === null ? null : Math.max(0, now - entry.startedAt),
    },
  };
}

export function projectCodeGraphBuildQueue(
  status: ReturnType<CodeGraphSchedulerQueue['queueStatus']>,
  now: number,
): WorkerCodeGraphBuildQueue {
  return {
    revision: status.revision,
    items: status.entries
      .slice(0, WORKER_CODE_GRAPH_QUEUE_MAX_ITEMS)
      .map((entry) => queueItem(entry, now)),
  };
}

export function createCodeGraphBuildQueueWorker(
  scheduler: CodeGraphSchedulerQueue,
  now: () => number = Date.now,
): CodeGraphBuildQueueWorker {
  const queue = (): WorkerCodeGraphBuildQueue =>
    projectCodeGraphBuildQueue(scheduler.queueStatus(), now());
  return {
    queue,
    reorder: (expectedRevision, orderedQueueItemIds) => {
      const cut = scheduler
        .queueStatus()
        .entries.slice(WORKER_CODE_GRAPH_QUEUE_MAX_ITEMS)
        .filter((entry) => entry.status === 'queued')
        .map((entry) => entry.id);
      const outcome = scheduler.reorderQueue({
        revision: expectedRevision,
        orderedQueuedEntryIds: [...orderedQueueItemIds, ...cut],
      });
      if (!('ok' in outcome)) return { ok: true, queue: queue() };
      return {
        ok: false,
        refusal: outcome.code === 'conflict' ? 'changed' : 'invalid-order',
        message: outcome.message,
      };
    },
    cancel: async (queueItemId) => {
      const canceledState = await scheduler.cancelQueueItem(queueItemId);
      return canceledState === null ? null : { queueItemId, canceledState };
    },
    build: (graphScope) => scheduler.build(graphScope),
    cancelWorktree: (workspaceId, worktreeId) =>
      scheduler.cancelWorktree(workspaceId, worktreeId),
  };
}

export interface CodeGraphWorktreeBuildCounts {
  readonly filesScanned: number;
  readonly filesParsed: number;
  readonly filesUnchanged: number;
  readonly filesSkipped: number;
  readonly filesRemoved: number;
  readonly parseFailures: number;
  readonly symbolCount: number;
  readonly edgeCount: number;
  readonly durationMs: number;
  readonly lastBuildAt?: number;
  readonly derivedDeferred?: boolean;
  readonly derived: readonly { readonly warnings: readonly string[] }[];
  readonly customLanguages: {
    readonly configPath: string;
    readonly diagnostics: readonly {
      readonly entryId: string | null;
      readonly message: string;
    }[];
  } | null;
}

const LIMITS = WORKER_CODE_GRAPH_BUILD_WARNING_LIMITS;

const ABSOLUTE_PATH = /(?:\b[A-Za-z]:[\\/]|(?<![\w.~-])\/)[^\s"'`,;()]+/g;

function portableText(roots: readonly string[]): (text: string) => string {
  return (text) => {
    let portable = text;
    for (const root of roots) {
      portable = portable
        .split(`${root}${path.sep}`)
        .join('')
        .split(root)
        .join('.');
    }
    return portable.replace(ABSOLUTE_PATH, '<path>');
  };
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function omittedNote(message: string, omitted: number): string {
  const note = ` (${omitted} more not shown)`;
  return `${message.slice(0, LIMITS.messageLength - note.length)}${note}`;
}

function boundedList<T>(
  items: T[],
  max: number,
  last: (item: T, omitted: number) => T,
): T[] {
  if (items.length <= max) return items;
  const kept = items.slice(0, max);
  const tail = kept[max - 1];
  if (tail !== undefined) kept[max - 1] = last(tail, items.length - max);
  return kept;
}

export function codeGraphWorktreeBuildResult(
  result: CodeGraphWorktreeBuildCounts,
  worktreeRoot: string | null,
): WorkerCodeGraphBuildResult {
  const portable = portableText([
    ...(result.customLanguages === null
      ? []
      : [path.dirname(result.customLanguages.configPath)]),
    ...(worktreeRoot === null ? [] : [worktreeRoot]),
  ]);
  return {
    kind: 'worktree',
    filesScanned: result.filesScanned,
    filesParsed: result.filesParsed,
    filesUnchanged: result.filesUnchanged,
    filesSkipped: result.filesSkipped,
    filesRemoved: result.filesRemoved,
    parseFailures: result.parseFailures,
    symbolCount: result.symbolCount,
    edgeCount: result.edgeCount,
    durationMs: Math.max(0, Math.round(result.durationMs)),
    lastBuildAt:
      result.lastBuildAt === undefined
        ? null
        : new Date(result.lastBuildAt).toISOString(),
    derivedPending: result.derivedDeferred === true,
    customLanguageDiagnostics:
      result.customLanguages === null
        ? null
        : boundedList(
            result.customLanguages.diagnostics.map((diagnostic) => ({
              entryId:
                diagnostic.entryId === null
                  ? null
                  : clip(diagnostic.entryId, LIMITS.entryIdLength),
              message: clip(portable(diagnostic.message), LIMITS.messageLength),
            })),
            LIMITS.diagnostics,
            (diagnostic, omitted) => ({
              entryId: null,
              message: omittedNote(diagnostic.message, omitted),
            }),
          ),
    derivedWarnings:
      result.derived.length === 0
        ? null
        : boundedList(
            result.derived
              .flatMap((repository) => repository.warnings)
              .map((warning) => clip(portable(warning), LIMITS.messageLength)),
            LIMITS.derivedWarnings,
            omittedNote,
          ),
  };
}

type WorktreeBuildScope = Extract<
  WorkerCodeGraphBuildParams['graphScope'],
  { kind: 'worktree' }
>;

export interface CodeGraphWorktreeGenerationStart {
  readonly reason:
    | Exclude<
        NonNullable<WorktreeBuildScope['background']>['trigger'],
        'summary-repair'
      >
    | 'tool-request'
    | 'manual';
  readonly options:
    | Record<string, never>
    | { readonly verifyContent: true }
    | { readonly forceReparse: true };
  readonly observedFingerprint?: string;
  readonly observedFingerprintMs?: number;
}

const BUILD_MODE_OPTIONS = {
  incremental: {},
  verified: { verifyContent: true },
  full: { forceReparse: true },
} as const;

export function codeGraphWorktreeGenerationStart(
  scope: WorktreeBuildScope,
): CodeGraphWorktreeGenerationStart {
  const { background } = scope;
  if (scope.mode === 'seed' || background?.trigger === 'summary-repair')
    throw codeGraphBuildFailedError('internal');
  const options = BUILD_MODE_OPTIONS[scope.mode];
  if (background === undefined)
    return {
      reason: scope.requestedBy === 'agent' ? 'tool-request' : 'manual',
      options,
    };
  return {
    reason: background.trigger,
    options,
    ...(background.observedFingerprint === undefined
      ? {}
      : {
          observedFingerprint: background.observedFingerprint.value,
          observedFingerprintMs: background.observedFingerprint.observedMs,
        }),
  };
}

const FAILURES: Readonly<Record<string, WorkerCodeGraphBuildFailure>> = {
  'worker-exit': 'worker_exit',
  'spawn-failed': 'spawn_failed',
  'post-failed': 'post_failed',
  'malformed-response': 'malformed_response',
};

export function codeGraphBuildRefusal(error: unknown): CanopyOperationError {
  const reason =
    typeof error === 'object' && error !== null && 'reason' in error
      ? error.reason
      : undefined;
  if (reason === 'unavailable') return codeGraphUnavailableError();
  if (reason === 'timeout') return codeGraphBuildTimedOutError();
  if (reason === 'canceled') return codeGraphBuildCanceledError();
  const failure = typeof reason === 'string' ? FAILURES[reason] : undefined;
  return codeGraphBuildFailedError(failure ?? 'internal', error);
}
