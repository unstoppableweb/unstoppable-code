import {
  chatWatcherSetupSchema,
  containsCanonicalChatWatcher,
} from '@canopy/desktop-shared/lib/chat-watcher-contracts';
import {
  pageActiveWatchers,
  projectSetupWatchersResultForProvider,
} from '@canopy/desktop-shared/lib/app-advisor-watchers';
import { isCanonicalChatWatcherTrigger } from '@canopy/desktop-shared/lib/chat-watcher-contracts';
import type {
  AppAdvisorWatcherDestination,
  SearchAppAdvisorWatchersInput,
} from '@canopy/desktop-shared/types';
import type { CanopyInjectedToolTextResult } from '../canopy-tools/core';
import {
  canonicalWorktreeFields,
  type WorktreeFieldPair,
} from '../project-discovery/task-reference';
import {
  legacySetupWatcherEntrySchema,
  legacySetupWatchersSchema,
  setupWatchersSchema,
} from './definitions';
import type { AppAdvisorToolRuntime } from './runtime';

export type AdvisorWatcherSetupRuntime = Pick<
  AppAdvisorToolRuntime,
  'setupWatchers' | 'setupCanonicalChatWatchers' | 'watcherDestination'
>;

function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidSetupWatchersArguments(): CanopyInjectedToolTextResult {
  return {
    text: [
      'Invalid arguments for SetupWatchers.',
      'Use { "watchers": [{ "trigger": "worktree_chat_completion", "target": { "kind": "worktree_chat", "projectId": "...", "worktreeId": "...", "chatId": "..." } }] } or the equivalent cowork chat (standalone_chat), worktree_chat_scope, cowork project (standalone_chat_project), worktree_pipeline, or worktree_hook target.',
      'Do not pass destinationChatId, targetKind, titles, display metadata, session keys, request ids, or chatId outside target.',
    ].join(' '),
    isError: true,
  };
}

const WATCHER_TARGET_WORKTREE_FIELDS: readonly WorktreeFieldPair[] = [
  ['worktreeId', 'projectId'],
  ['taskId', 'projectId'],
];

async function withCanonicalWatcherTarget<E extends { target: object }>(
  entry: E,
  runtime: AdvisorWatcherSetupRuntime,
): Promise<E> {
  const target = await canonicalWorktreeFields(
    entry.target,
    WATCHER_TARGET_WORKTREE_FIELDS,
    { kind: 'app_advisor', chatId: runtime.watcherDestination.chatId },
  );
  return target === entry.target ? entry : { ...entry, target };
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed;
  } catch {
    return undefined;
  }
}

function recordFromValue(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) return value;
  const parsed = parseJsonValue(value);
  return isRecord(parsed) ? parsed : undefined;
}

function arrayFromValue(value: unknown): unknown[] | undefined {
  if (isUnknownArray(value)) return value;
  const parsed = parseJsonValue(value);
  return isUnknownArray(parsed) ? parsed : undefined;
}

function nonBlankString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

const TARGET_KIND_BY_TRIGGER = {
  worktree_chat_completion: 'worktree_chat',
  standalone_chat_completion: 'standalone_chat',
  worktree_new_chat_started: 'worktree_chat_scope',
  standalone_new_chat_started: 'standalone_chat_project',
  worktree_pipeline_completion: 'worktree_pipeline',
  worktree_hook_triggered: 'worktree_hook',
} as const;

function watcherTargetKind(value: unknown): string | undefined {
  if (
    value === 'worktree_chat' ||
    value === 'standalone_chat' ||
    value === 'worktree_chat_scope' ||
    value === 'standalone_chat_project' ||
    value === 'worktree_pipeline' ||
    value === 'worktree_hook'
  ) {
    return value;
  }
  return undefined;
}

function triggerTargetKind(value: unknown): string | undefined {
  return typeof value === 'string' && value in TARGET_KIND_BY_TRIGGER
    ? TARGET_KIND_BY_TRIGGER[value as keyof typeof TARGET_KIND_BY_TRIGGER]
    : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = nonBlankString(value);
    if (text) return text;
  }
  return undefined;
}

function normalizeSetupWatcherEntry(value: unknown): unknown {
  const entry = recordFromValue(value);
  if (!entry) return value;

  const parsedTarget = recordFromValue(entry.target);
  const sourceTarget = parsedTarget ?? {};
  const kind =
    watcherTargetKind(sourceTarget.kind) ??
    watcherTargetKind(entry.targetKind) ??
    triggerTargetKind(entry.trigger);
  const target: Record<string, unknown> = {};
  if (kind) target.kind = kind;

  if (kind === 'worktree_chat') {
    target.projectId = firstString(
      sourceTarget.projectId,
      sourceTarget.workspaceId,
      entry.projectId,
      entry.workspaceId,
    );
    target.worktreeId = firstString(sourceTarget.worktreeId, entry.worktreeId);
    target.chatId = firstString(
      sourceTarget.chatId,
      sourceTarget.tabId,
      sourceTarget.id,
      entry.chatId,
      entry.tabId,
    );
  } else if (kind === 'standalone_chat') {
    target.projectId = firstString(
      sourceTarget.projectId,
      sourceTarget.standaloneProjectId,
      entry.projectId,
      entry.standaloneProjectId,
    );
    target.chatId = firstString(
      sourceTarget.chatId,
      sourceTarget.id,
      entry.chatId,
    );
  } else if (kind === 'worktree_chat_scope') {
    target.projectId = firstString(
      sourceTarget.projectId,
      sourceTarget.workspaceId,
      entry.projectId,
      entry.workspaceId,
    );
    target.worktreeId = firstString(sourceTarget.worktreeId, entry.worktreeId);
  } else if (kind === 'standalone_chat_project') {
    target.projectId = firstString(
      sourceTarget.projectId,
      sourceTarget.standaloneProjectId,
      entry.projectId,
      entry.standaloneProjectId,
    );
  } else if (kind === 'worktree_pipeline') {
    target.projectId = firstString(
      sourceTarget.projectId,
      sourceTarget.workspaceId,
      entry.projectId,
      entry.workspaceId,
    );
    target.worktreeId = firstString(sourceTarget.worktreeId, entry.worktreeId);
    const executionId = firstString(
      sourceTarget.executionId,
      sourceTarget.id,
      entry.executionId,
    );
    if (executionId) target.executionId = executionId;
    const pipelineId = firstString(sourceTarget.pipelineId, entry.pipelineId);
    if (pipelineId) target.pipelineId = pipelineId;
    if (Array.isArray(sourceTarget.terminalStatuses)) {
      target.terminalStatuses = sourceTarget.terminalStatuses;
    } else if (Array.isArray(entry.terminalStatuses)) {
      target.terminalStatuses = entry.terminalStatuses;
    } else {
      const status = firstString(sourceTarget.status, entry.status);
      if (
        status === 'success' ||
        status === 'failure' ||
        status === 'cancelled'
      ) {
        target.terminalStatuses = [status];
      }
    }
  } else if (kind === 'worktree_hook') {
    target.projectId = firstString(
      sourceTarget.projectId,
      sourceTarget.workspaceId,
      entry.projectId,
      entry.workspaceId,
    );
    target.worktreeId = firstString(sourceTarget.worktreeId, entry.worktreeId);
    target.triggerName = firstString(
      sourceTarget.triggerName,
      sourceTarget.hookTrigger,
      entry.triggerName,
      entry.hookTrigger,
    );
    const hookKey = firstString(sourceTarget.hookKey, entry.hookKey);
    if (hookKey) target.hookKey = hookKey;
    const scope = firstString(sourceTarget.scope, entry.scope);
    if (scope) target.scope = scope;
    const repoId = firstString(sourceTarget.repoId, entry.repoId);
    if (repoId) target.repoId = repoId;
  } else if (parsedTarget) {
    return entry;
  }

  const normalized: Record<string, unknown> = {
    trigger: entry.trigger,
    target,
  };
  for (const field of [
    'label',
    'followUpInstruction',
    'allowDuplicate',
    'armForNextCompletion',
  ] as const) {
    if (entry[field] !== undefined) {
      normalized[field] = entry[field];
    }
  }
  return normalized;
}

function normalizeSetupWatchersArgs(rawArgs: unknown): unknown {
  const args = recordFromValue(rawArgs) ?? rawArgs;
  const watcherArray = arrayFromValue(args);
  if (watcherArray) {
    return { watchers: watcherArray.map(normalizeSetupWatcherEntry) };
  }
  if (!isRecord(args)) return rawArgs;
  const watchers = arrayFromValue(args.watchers);
  if (watchers) {
    return {
      ...args,
      watchers: watchers.map(normalizeSetupWatcherEntry),
    };
  }
  if (
    args.trigger !== undefined ||
    args.target !== undefined ||
    args.targetKind !== undefined
  ) {
    return { watchers: [normalizeSetupWatcherEntry(args)] };
  }
  return args;
}

export async function setupAdvisorWatchers(
  rawArgs: unknown,
  runtime: AdvisorWatcherSetupRuntime,
  toolUseId: string | undefined,
): Promise<CanopyInjectedToolTextResult> {
  const canonicalBatch = containsCanonicalChatWatcher(rawArgs);
  const parsed = (
    canonicalBatch
      ? chatWatcherSetupSchema(
          legacySetupWatcherEntrySchema,
          normalizeSetupWatcherEntry,
        )
      : setupWatchersSchema
  ).safeParse(canonicalBatch ? rawArgs : normalizeSetupWatchersArgs(rawArgs));
  if (!parsed.success) {
    return invalidSetupWatchersArguments();
  }
  if (canonicalBatch) {
    if (!runtime.setupCanonicalChatWatchers) {
      return {
        text: jsonText({
          ok: false,
          code: 'runtime_unavailable',
          error: 'Canonical chat watcher runtime is unavailable.',
        }),
        isError: true,
      };
    }
    const response = await runtime.setupCanonicalChatWatchers(
      {
        ...parsed.data,
        watchers: await Promise.all(
          parsed.data.watchers.map((entry) =>
            withCanonicalWatcherTarget(entry, runtime),
          ),
        ),
      },
      { toolUseId },
    );
    return {
      text: jsonText(projectSetupWatchersResultForProvider(response)),
      isError: response.ok !== true,
    };
  }
  const legacy = legacySetupWatchersSchema.safeParse(parsed.data);
  if (!legacy.success) return invalidSetupWatchersArguments();
  const response = await runtime.setupWatchers(
    {
      ...legacy.data,
      watchers: await Promise.all(
        legacy.data.watchers.map((entry) =>
          withCanonicalWatcherTarget(entry, runtime),
        ),
      ),
    },
    { toolUseId },
  );
  return {
    text: jsonText(projectSetupWatchersResultForProvider(response)),
    isError: response.ok !== true,
  };
}

export async function searchAdvisorWatchers(
  input: SearchAppAdvisorWatchersInput,
  destination: AppAdvisorWatcherDestination,
): ReturnType<AppAdvisorToolRuntime['searchWatchers']> {
  if (
    input.targetBotId === undefined &&
    typeof input.targetProjectId === 'string' &&
    typeof input.targetTaskId === 'string'
  ) {
    input = await canonicalWorktreeFields(
      input,
      [['targetTaskId', 'targetProjectId']],
      { kind: 'app_advisor', chatId: destination.chatId },
    );
  }
  const { getAppAdvisorWatcherService } = await import('./watchers');
  const service = getAppAdvisorWatcherService();
  const result = await service.search(input, destination);
  if (input.includeActive === false)
    return {
      catalog: result.catalog,
      activeWatchers: [],
      activeReturned: 0,
      activeTotalMatches: 0,
    };
  const projected = await service.projectCanonicalChatWatchers({
    destination,
    recipient: { kind: 'root' },
  });
  const page = pageActiveWatchers(
    [
      ...result.activeWatchers.filter(
        (watcher) =>
          !isCanonicalChatWatcherTrigger(watcher.trigger) &&
          watcher.trigger !== 'worktree_chat_completion' &&
          watcher.trigger !== 'standalone_chat_completion' &&
          watcher.trigger !== 'worktree_new_chat_started' &&
          watcher.trigger !== 'standalone_new_chat_started',
      ),
      ...projected,
    ],
    input,
  );
  if (!page.ok) return page;
  return {
    catalog: result.catalog,
    activeWatchers: page.activeWatchers,
    activeReturned: page.activeReturned,
    activeTotalMatches: page.activeTotalMatches,
    ...(page.activeNextCursor
      ? { activeNextCursor: page.activeNextCursor }
      : {}),
  };
}
