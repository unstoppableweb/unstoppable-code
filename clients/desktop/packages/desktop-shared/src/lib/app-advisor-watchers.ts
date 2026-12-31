import {
  buildAgentWatcherCatalog,
  rankAgentWatcherHookTriggers,
  searchAgentWatcherCatalog,
  type AgentWatcherCatalogEntry,
} from '@canopy/agent-actions/watchers/catalog';
import type { CanonicalChatWatcherSetupResult } from './chat-watcher-contracts';
import type {
  AppAdvisorWatcherSummary,
  AppAdvisorWatcherTarget,
  AppAdvisorWatcherTriggerType,
  HookWatcherTriggerCatalogEntry,
  SearchAppAdvisorWatchersInput,
  SearchAppAdvisorWatchersResult,
  SetupAppAdvisorWatchersResult,
  WatcherSearchTarget,
} from '../types';
import type {
  GitHubPullRequestNotificationSelection,
  GitHubPullRequestWatcherEventKind,
} from '../types/github-watchers';
import {
  createHookKey,
  getHookTriggerDisplayName,
  SUPPORTED_HOOK_TRIGGERS,
} from '../hooks';
import { type NormalizedWatchGitHubItemsInput } from '@canopy/protocol/app-advisor-watchers/github-requests';
import { PR_MERGE_QUEUE_KNOWN_PHASES } from './pr-merge-queue';

export {
  isPersistedGitHubPullRequestTarget,
  normalizeWatchGitHubItemsFamilyRequest,
  normalizeWatchGitHubItemsInput,
  normalizeWatchGitHubItemsRequest,
  type NormalizedWatchGitHubItemsFamilyRequest,
  type NormalizedWatchGitHubItemsInput,
  type NormalizedWatchGitHubItemsRequest,
  type NormalizedWatchGitHubPullRequestsRequest,
  type NormalizeWatchGitHubItemsFamilyRequestResult,
  type NormalizeWatchGitHubItemsRequestResult,
  type NormalizeWatchGitHubItemsResult,
} from '@canopy/protocol/app-advisor-watchers/github-requests';

export type AppAdvisorWatcherCatalogEntry =
  AgentWatcherCatalogEntry<HookWatcherTriggerCatalogEntry>;

const HOOK_TRIGGER_KEYWORDS: Partial<Record<string, readonly string[]>> = {
  'worktree:precommit:failure': [
    'precommit',
    'pre-commit',
    'commit',
    'failure',
  ],
  'pr:create': ['pull request', 'opened', 'created', 'new'],
  'pr:reviews:new': ['review', 'reviewed', 'submitted', 'new'],
  'pr:reviews:new:has-comments': [
    'review',
    'reviews',
    'comment',
    'comments',
    'inline',
    'feedback',
  ],
  'pr:update:comments': [
    'comment',
    'comments',
    'discussion',
    'conversation',
    'updated',
    'new',
  ],
  'pr:update:labels': ['label', 'labels', 'tag', 'tags'],
  'pr:checks:fail': ['check', 'checks', 'ci', 'failed', 'failure'],
  'pr:checks:pass': ['check', 'checks', 'ci', 'passed', 'success'],
  'pr:checks:pass:all': ['check', 'checks', 'ci', 'passed', 'success', 'all'],
  'pr:checks:finished': ['check', 'checks', 'ci', 'finished', 'complete'],
  'pr:checks:finished:has-fail': [
    'check',
    'checks',
    'ci',
    'finished',
    'failed',
    'failure',
  ],
  'pr:merge-conflicts': ['merge', 'conflict', 'conflicts'],
  'pr:queue:removed': [
    'pull request',
    'merge queue',
    'removed',
    'removal',
    'dequeued',
    'kicked',
    'ejected',
    'failed',
  ],
  'pr:queue:entered': [
    'pull request',
    'merge queue',
    'entered',
    'enqueued',
    'queued',
    'added',
  ],
  'pr:merged': ['merge', 'merged'],
  'pr:closed': ['closed', 'close'],
};

export const HOOK_TRIGGER_CATALOG: readonly HookWatcherTriggerCatalogEntry[] =
  SUPPORTED_HOOK_TRIGGERS.map((triggerName) => {
    const title = getHookTriggerDisplayName(triggerName);
    return {
      triggerName,
      title,
      hookKeyExamples: {
        project: createHookKey('project', triggerName),
        workspaceRoot: createHookKey('workspace-root', triggerName),
        workspaceRepoPattern: `workspace-repo:<repoId>:${triggerName}`,
      },
      setupTarget: { triggerName },
      keywords: [
        triggerName,
        title,
        ...(HOOK_TRIGGER_KEYWORDS[triggerName] ?? []),
      ],
    };
  });

const LEGACY_CHAT_WATCHER_TRIGGERS: ReadonlySet<AppAdvisorWatcherTriggerType> =
  new Set<AppAdvisorWatcherTriggerType>([
    'worktree_chat_completion',
    'standalone_chat_completion',
    'worktree_new_chat_started',
    'standalone_new_chat_started',
  ]);

const WATCHER_CATALOG: readonly AppAdvisorWatcherCatalogEntry[] =
  buildAgentWatcherCatalog({
    hookTriggers: HOOK_TRIGGER_CATALOG,
    hookTriggerNames: SUPPORTED_HOOK_TRIGGERS,
    pullRequestQueuePhases: PR_MERGE_QUEUE_KNOWN_PHASES,
  });

export const APP_ADVISOR_WATCHER_CATALOG: readonly AppAdvisorWatcherCatalogEntry[] =
  WATCHER_CATALOG.map((entry) =>
    LEGACY_CHAT_WATCHER_TRIGGERS.has(entry.trigger)
      ? { ...entry, hidden: true }
      : entry,
  );

export function searchAppAdvisorWatchers(
  input: SearchAppAdvisorWatchersInput = {},
  activeWatchers: AppAdvisorWatcherSummary[] = [],
  options: {
    botsEnabled?: boolean;
    includeLegacyChatTriggers?: boolean;
    isCoworkProject?: (projectId: string) => boolean;
  } = {},
): SearchAppAdvisorWatchersResult {
  const includeActive = input.includeActive !== false;
  const catalog = options.includeLegacyChatTriggers
    ? WATCHER_CATALOG
    : APP_ADVISOR_WATCHER_CATALOG;
  return {
    catalog: searchAgentWatcherCatalog(
      options.botsEnabled === false
        ? catalog.filter(
            (entry) =>
              entry.trigger !== 'bot_task_chat_completion' &&
              entry.trigger !== 'bot_new_chat_started',
          )
        : catalog,
      input,
    ),
    activeWatchers: includeActive
      ? activeWatchers.map((watcher) =>
          projectActiveWatcherForProvider(watcher, options.isCoworkProject),
        )
      : [],
  };
}

export function watcherSearchTarget(
  target: AppAdvisorWatcherTarget,
  isCoworkProject: (projectId: string) => boolean = () => false,
): WatcherSearchTarget | undefined {
  if (target.kind === 'worktree_pipeline')
    return {
      projectId: target.projectId,
      ...(isCoworkProject(target.projectId)
        ? {}
        : { taskId: target.worktreeId }),
      ...(target.executionId ? { executionId: target.executionId } : {}),
      ...(target.pipelineId ? { pipelineId: target.pipelineId } : {}),
    };
  if (target.kind === 'worktree_hook')
    return {
      projectId: target.projectId,
      taskId: target.worktreeId,
      triggerName: target.triggerName,
      ...(target.hookKey ? { hookKey: target.hookKey } : {}),
    };
  return undefined;
}

export const DEFAULT_ACTIVE_WATCHER_PAGE_SIZE = 50;
export const MAX_ACTIVE_WATCHER_PAGE_SIZE = 200;
export const MAX_ACTIVE_WATCHER_QUERY_LENGTH = 500;

type PageableWatcherRow = { id: string; label?: string; target?: object };

const TARGET_FILTER_KEYS = [
  ['targetProjectId', 'projectId'],
  ['targetBotId', 'botId'],
  ['targetTaskId', 'taskId'],
  ['targetChatId', 'chatId'],
] as const;

function targetId(
  target: object | undefined,
  key: 'projectId' | 'botId' | 'taskId' | 'chatId',
): string | undefined {
  if (!target || !(key in target)) return undefined;
  const value: unknown = Reflect.get(target, key);
  return typeof value === 'string' ? value : undefined;
}

function fingerprint(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function pageActiveWatchers<T extends PageableWatcherRow>(
  rows: readonly T[],
  input: SearchAppAdvisorWatchersInput,
):
  | {
      ok: true;
      activeWatchers: T[];
      activeReturned: number;
      activeTotalMatches: number;
      activeNextCursor?: string;
    }
  | { ok: false; error: string } {
  if (input.targetProjectId !== undefined && input.targetBotId !== undefined)
    return {
      ok: false,
      error: 'targetProjectId and targetBotId cannot be combined.',
    };
  const query = (input.activeQuery ?? '').trim().toLowerCase();
  if (query.length > MAX_ACTIVE_WATCHER_QUERY_LENGTH)
    return { ok: false, error: 'activeQuery is too long.' };
  const pageSize = Math.min(
    MAX_ACTIVE_WATCHER_PAGE_SIZE,
    Math.max(
      1,
      Math.floor(input.activePageSize ?? DEFAULT_ACTIVE_WATCHER_PAGE_SIZE),
    ),
  );
  const matches = rows.filter((row) => {
    for (const [filter, key] of TARGET_FILTER_KEYS) {
      const wanted = input[filter];
      if (wanted !== undefined && targetId(row.target, key) !== wanted)
        return false;
    }
    if (!query) return true;
    return [
      row.id,
      row.label,
      ...TARGET_FILTER_KEYS.map(([, key]) => targetId(row.target, key)),
    ].some((value) => value?.toLowerCase().includes(query));
  });
  const key = fingerprint(
    JSON.stringify([
      query,
      ...TARGET_FILTER_KEYS.map(([filter]) => input[filter] ?? null),
    ]),
  );
  let offset = 0;
  if (input.activeCursor !== undefined) {
    const match = /^v1\.(\d{1,9})\.([0-9a-f]{8})$/.exec(input.activeCursor);
    if (!match || match[2] !== key)
      return { ok: false, error: 'Invalid activeCursor.' };
    offset = Number(match[1]);
  }
  const page = matches.slice(offset, offset + pageSize);
  const next = offset + page.length;
  return {
    ok: true,
    activeWatchers: page,
    activeReturned: page.length,
    activeTotalMatches: matches.length,
    ...(next < matches.length ? { activeNextCursor: `v1.${next}.${key}` } : {}),
  };
}

function projectActiveWatcherForProvider(
  watcher: AppAdvisorWatcherSummary,
  isCoworkProject?: (projectId: string) => boolean,
): SearchAppAdvisorWatchersResult['activeWatchers'][number] {
  const availability = watcher.availability
    ? { availability: watcher.availability }
    : {};
  if (watcher.target.kind === 'github_workflow_runs') {
    return {
      ...availability,
      id: watcher.id,
      trigger: watcher.trigger,
      status: watcher.status,
      label: watcher.label,
      targetKind: watcher.target.kind,
      itemCount: watcher.target.items.length,
      repositoryCount: watcher.target.display.repositories.length,
      selectedFilters: {
        statuses: [...watcher.target.notifyOn.statuses],
        conclusions: [...watcher.target.notifyOn.conclusions],
        jobConclusions: [...watcher.target.notifyOn.jobConclusions],
      },
      samples: watcher.target.display.sample.slice(0, 2).map((sample) => ({
        ...sample,
      })),
      ...(watcher.githubRateLimitedUntil
        ? { rateLimitedUntil: watcher.githubRateLimitedUntil }
        : {}),
    };
  }
  if (watcher.target.kind === 'github_pull_requests') {
    return {
      ...availability,
      id: watcher.id,
      trigger: watcher.trigger,
      status: watcher.status,
      label: watcher.label,
      targetKind: watcher.target.kind,
      itemCount: watcher.target.items.length,
      repositoryCount: watcher.target.display.repositories.length,
      ...(watcher.githubRateLimitedUntil
        ? { rateLimitedUntil: watcher.githubRateLimitedUntil }
        : {}),
    };
  }
  const target = watcherSearchTarget(watcher.target, isCoworkProject);
  return {
    ...availability,
    id: watcher.id,
    trigger: watcher.trigger,
    status: watcher.status,
    label: watcher.label,
    targetKind: watcher.target.kind,
    ...(target ? { target } : {}),
  };
}

export function githubWatcherEventKinds(
  notifyOn: NormalizedWatchGitHubItemsInput['notifyOn'],
): Array<'workflow_run_transition' | 'workflow_job_completed'> {
  return [
    ...(notifyOn.statuses.length > 0 || notifyOn.conclusions.length > 0
      ? (['workflow_run_transition'] as const)
      : []),
    ...(notifyOn.jobConclusions.length > 0
      ? (['workflow_job_completed'] as const)
      : []),
  ];
}

export function githubPullRequestWatcherEventKinds(
  notifyOn?: GitHubPullRequestNotificationSelection,
): GitHubPullRequestWatcherEventKind[] {
  return [
    'pull_request_merged',
    'pull_request_closed',
    'pull_request_queue_removed',
    'pull_request_queue_history_incomplete',
    ...(notifyOn?.queueEntered
      ? (['pull_request_queue_entered'] as const)
      : []),
    ...(notifyOn && notifyOn.queuePhases.length > 0
      ? (['pull_request_queue_phase_changed'] as const)
      : []),
  ];
}

export function projectSetupWatchersResultForProvider(
  result: SetupAppAdvisorWatchersResult | CanonicalChatWatcherSetupResult,
): unknown {
  if (!result.ok) return result;
  return {
    ok: true,
    results: result.results.map((entry) => {
      const { watcher } = entry;
      if (!watcher.target || !('kind' in watcher.target)) {
        return { status: entry.status, watcher: { ...watcher } };
      }
      return {
        status: entry.status,
        watcher: {
          id: watcher.id,
          trigger: watcher.trigger,
          status: watcher.status,
          label: watcher.label,
          targetKind: watcher.target.kind,
        },
      };
    }),
  };
}

export function rankHookTriggers(
  hookTriggers: readonly HookWatcherTriggerCatalogEntry[],
  query: string,
): HookWatcherTriggerCatalogEntry[] {
  return rankAgentWatcherHookTriggers(hookTriggers, query);
}

export function describeWatcherFiredKind(watcher: {
  trigger: AppAdvisorWatcherTriggerType;
  target: AppAdvisorWatcherTarget;
}): string {
  const withDetail = (label: string, detail?: string): string => {
    const trimmed = detail?.trim();
    return trimmed ? `${label} (${trimmed})` : label;
  };
  const { target } = watcher;
  switch (target.kind) {
    case 'scheduled_wakeup':
      return 'Scheduled wakeup';
    case 'command_watch':
      return 'Watch command';
    case 'worktree_chat':
    case 'standalone_chat':
      return withDetail('Chat completion', target.chatTitle);
    case 'worktree_chat_scope':
      return withDetail('New chat', target.worktreeBranchName);
    case 'standalone_chat_project':
      return withDetail('New chat', target.projectName);
    case 'worktree_pipeline':
      return withDetail('Workflow completion', target.pipelineName);
    case 'worktree_hook':
      return withDetail(
        'Hook',
        target.hookLabel ?? getHookTriggerDisplayName(target.triggerName),
      );
    case 'automation':
      return withDetail('Scheduled run', target.automationName);
    case 'github_pull_requests': {
      const [first] = target.items;
      return withDetail(
        'GitHub pull request',
        target.items.length === 1 && first
          ? `${first.repository}#${first.number}`
          : `${target.items.length} pull requests`,
      );
    }
    case 'github_workflow_runs': {
      const repositories =
        target.display.repositories.length > 0
          ? target.display.repositories
          : Array.from(new Set(target.items.map((item) => item.repository)));
      return withDetail(
        'GitHub workflow run',
        repositories.length === 1
          ? repositories[0]
          : `${repositories.length} repositories`,
      );
    }
  }
}
