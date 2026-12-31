import type {
  GitHubPullRequestNotificationSelection,
  GitHubPullRequestTarget,
  GitHubWorkflowRunInput,
  WatchGitHubItemsInput,
  WatchGitHubItemsResult,
} from './github';
import {
  isPrMergeQueueKnownPhase,
  PR_MERGE_QUEUE_KNOWN_PHASES,
  type PrMergeQueueKnownPhase,
} from './merge-queue';
import {
  GITHUB_WORKFLOW_JOB_CONCLUSIONS,
  GITHUB_WORKFLOW_RUN_CONCLUSIONS,
  GITHUB_WORKFLOW_RUN_INTERMEDIATE_STATUSES,
} from '../github-workflows';
import {
  isGitHubPullRequestUrl,
  normalizeGitHubPullRequestNumber,
  normalizeGitHubRepositoryReference,
} from '../portable-tasks/pull-request-reference';
import {
  MAX_GITHUB_PULL_REQUEST_WATCH_ITEMS,
  normalizeGitHubPullRequestTargets,
} from './github-pull-request-references';
import type { AppAdvisorWatcherTarget } from './watchers';

export type NormalizedWatchGitHubItemsInput = Omit<
  WatchGitHubItemsInput,
  'items' | 'notifyOn'
> & {
  items: Array<{
    kind: 'workflow_run';
    repository: string;
    runId: string;
    requestedAttempt?: number;
  }>;
  notifyOn: {
    statuses: (typeof GITHUB_WORKFLOW_RUN_INTERMEDIATE_STATUSES)[number][];
    conclusions: (typeof GITHUB_WORKFLOW_RUN_CONCLUSIONS)[number][];
    jobConclusions: (typeof GITHUB_WORKFLOW_JOB_CONCLUSIONS)[number][];
  };
};

export type NormalizeWatchGitHubItemsResult =
  | {
      ok: true;
      value: NormalizedWatchGitHubItemsInput;
      sourceIndexByKey: Map<string, number>;
    }
  | Extract<WatchGitHubItemsResult, { ok: false }>;

const WATCH_GITHUB_ITEM_KEYS = [
  'kind',
  'repository',
  'runId',
  'requestedAttempt',
] as const;
const WATCH_GITHUB_REFERENCE_ITEM_KEYS = [
  'kind',
  'target',
  'repository',
  'runAttempt',
] as const;
const WATCH_GITHUB_RUN_ID_ITEM_KEYS = [
  'kind',
  'repository',
  'runId',
  'runAttempt',
] as const;
const WATCH_GITHUB_INPUT_KEYS = [
  'items',
  'repository',
  'notifyOn',
  'label',
  'followUpInstruction',
  'allowDuplicate',
] as const;
const WATCH_GITHUB_NOTIFY_KEYS = [
  'run',
  'jobs',
  'statuses',
  'conclusions',
] as const;
const WATCH_GITHUB_RUN_NOTIFY_KEYS = ['statuses', 'conclusions'] as const;
const WATCH_GITHUB_JOB_NOTIFY_KEYS = ['conclusions'] as const;

export function hasOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isGitHubWorkflowRunReference(
  value: unknown,
): value is string | number {
  return typeof value === 'string' || typeof value === 'number';
}

function isWatchGitHubItemInput(
  value: unknown,
): value is GitHubWorkflowRunInput {
  if (isGitHubWorkflowRunReference(value)) return true;
  const item = recordValue(value);
  if (!item || item.kind !== 'workflow_run') return false;
  if (item.repository !== undefined && typeof item.repository !== 'string') {
    return false;
  }
  if (
    item.runAttempt !== undefined &&
    (typeof item.runAttempt !== 'number' ||
      !Number.isSafeInteger(item.runAttempt) ||
      item.runAttempt <= 0)
  ) {
    return false;
  }
  if ('target' in item) {
    return (
      !('runId' in item) &&
      hasOnlyKeys(item, WATCH_GITHUB_REFERENCE_ITEM_KEYS) &&
      isGitHubWorkflowRunReference(item.target)
    );
  }
  return (
    hasOnlyKeys(item, WATCH_GITHUB_RUN_ID_ITEM_KEYS) &&
    isGitHubWorkflowRunReference(item.runId)
  );
}

function normalizeRepository(value: unknown): string | null {
  if (typeof value !== 'string' || value !== value.trim()) return null;
  if (
    value.includes('://') ||
    value.includes('?') ||
    value.includes('#') ||
    value.includes('\\') ||
    value.includes(':')
  ) {
    return null;
  }
  const segments = value.split('/');
  if (
    segments.length !== 2 ||
    segments[0].includes('.') ||
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === '.' ||
        segment === '..' ||
        !/^[A-Za-z0-9_.-]+$/.test(segment),
    )
  ) {
    return null;
  }
  return `${segments[0].toLowerCase()}/${segments[1].toLowerCase()}`;
}

function normalizeRunId(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  try {
    const numeric = BigInt(value);
    return numeric > BigInt(0) ? numeric.toString() : null;
  } catch {
    return null;
  }
}

function normalizeSelection<T extends string>(
  value: unknown,
  known: readonly T[],
): T[] | null {
  if (value === 'any') return [...known];
  if (!Array.isArray(value) || value.length === 0) return null;
  const selected = new Set<T>();
  const isKnown = (item: string): item is T =>
    known.some((knownItem) => knownItem === item);
  for (const item of value) {
    if (typeof item !== 'string' || !isKnown(item) || selected.has(item)) {
      return null;
    }
    selected.add(item);
  }
  return known.filter((item) => selected.has(item));
}

export type NormalizedWatchGitHubItemsRequest = Omit<
  WatchGitHubItemsInput,
  'items' | 'notifyOn'
> & {
  items: GitHubWorkflowRunInput[];
  notifyOn: NormalizedWatchGitHubItemsInput['notifyOn'];
};

export type NormalizeWatchGitHubItemsRequestResult =
  | { ok: true; value: NormalizedWatchGitHubItemsRequest }
  | Extract<WatchGitHubItemsResult, { ok: false }>;

/** Fully validated pull request watcher request, items in request order. */
export interface NormalizedWatchGitHubPullRequestsRequest {
  family: 'pull_request';
  items: GitHubPullRequestTarget[];
  /** Omitted for the default (merge, close, and queue removal only). */
  notifyOn?: GitHubPullRequestNotificationSelection;
  label?: string;
  followUpInstruction?: string;
  allowDuplicate?: boolean;
}

export type NormalizedWatchGitHubItemsFamilyRequest =
  | ({ family: 'workflow_run' } & NormalizedWatchGitHubItemsRequest)
  | NormalizedWatchGitHubPullRequestsRequest;

export type NormalizeWatchGitHubItemsFamilyRequestResult =
  | { ok: true; value: NormalizedWatchGitHubItemsFamilyRequest }
  | Extract<WatchGitHubItemsResult, { ok: false }>;

const MAX_GITHUB_WORKFLOW_RUN_WATCH_ITEMS = 20;
const MIXED_GITHUB_FAMILIES_MESSAGE =
  'Use one target family per watcher: workflow runs or pull requests, not both.';
const PULL_REQUEST_URL_AS_RUN_MESSAGE =
  'This is a pull request URL, not a workflow run. To watch a pull request, pass {"kind":"pull_request","target":"<pull request URL>"}.';
const PULL_REQUEST_NOTIFY_ON_MESSAGE =
  'Pull request watchers always notify on merge, close, and merge queue removal. notifyOn accepts only {"queue":{"entered":true,"phases":[...]}}.';
const PULL_REQUEST_QUEUE_PHASES_MESSAGE = `notifyOn.queue.phases must be "any" or a list of: ${PR_MERGE_QUEUE_KNOWN_PHASES.join(', ')}.`;
const WORKFLOW_RUN_QUEUE_MESSAGE =
  'notifyOn.queue applies only to pull request watchers.';
const WATCH_GITHUB_PULL_REQUEST_NOTIFY_KEYS = ['queue'] as const;
const WATCH_GITHUB_PULL_REQUEST_QUEUE_KEYS = ['entered', 'phases'] as const;

type WatchGitHubItemsEnvelope =
  | {
      ok: true;
      family: 'workflow_run' | 'pull_request';
      value: Record<string, unknown>;
      items: unknown[];
    }
  | Extract<WatchGitHubItemsResult, { ok: false }>;

function readWatchGitHubItemsEnvelope(
  input: unknown,
): WatchGitHubItemsEnvelope {
  const value = recordValue(input);
  if (!value || !hasOnlyKeys(value, WATCH_GITHUB_INPUT_KEYS)) {
    return invalidWatchGitHubItems();
  }
  const items = value.items;
  if (!Array.isArray(items) || items.length === 0) {
    return invalidWatchGitHubItems(undefined, 'items');
  }
  const hasPullRequest = items.some(
    (item) => isRecord(item) && item.kind === 'pull_request',
  );
  const hasWorkflowRun = items.some(
    (item) =>
      isGitHubWorkflowRunReference(item) ||
      (isRecord(item) && item.kind === 'workflow_run'),
  );
  if (hasPullRequest && hasWorkflowRun) {
    return invalidWatchGitHubItems(MIXED_GITHUB_FAMILIES_MESSAGE, 'items');
  }
  return {
    ok: true,
    family: hasPullRequest ? 'pull_request' : 'workflow_run',
    value,
    items,
  };
}

function invalidWatchGitHubItems(
  message = 'Invalid WatchGitHubItems input.',
  field?: 'items' | 'repository' | 'notifyOn',
): Extract<WatchGitHubItemsResult, { ok: false }> {
  return {
    ok: false,
    code: 'invalid_input',
    message,
    ...(field ? { field } : {}),
  };
}

function optionalWatcherFields(
  value: Record<string, unknown>,
): Pick<
  NormalizedWatchGitHubPullRequestsRequest,
  'label' | 'followUpInstruction' | 'allowDuplicate'
> {
  return {
    ...(typeof value.label === 'string' ? { label: value.label } : {}),
    ...(typeof value.followUpInstruction === 'string'
      ? { followUpInstruction: value.followUpInstruction }
      : {}),
    ...(typeof value.allowDuplicate === 'boolean'
      ? { allowDuplicate: value.allowDuplicate }
      : {}),
  };
}

function hasInvalidScalarFields(value: Record<string, unknown>): boolean {
  return (
    (value.repository !== undefined && typeof value.repository !== 'string') ||
    (value.label !== undefined && typeof value.label !== 'string') ||
    (value.followUpInstruction !== undefined &&
      typeof value.followUpInstruction !== 'string') ||
    (value.allowDuplicate !== undefined &&
      typeof value.allowDuplicate !== 'boolean')
  );
}

/**
 * Validate a WatchGitHubItems request and route it to one target family.
 * Pull request items are fully normalized here (no GitHub request needed);
 * workflow-run items keep raw references for the async run resolver.
 */
export function normalizeWatchGitHubItemsFamilyRequest(
  input: unknown,
  options: { repositoryCandidates?: readonly string[] } = {},
): NormalizeWatchGitHubItemsFamilyRequestResult {
  const envelope = readWatchGitHubItemsEnvelope(input);
  if (!envelope.ok) return envelope;
  const { value, items } = envelope;
  if (envelope.family === 'workflow_run') {
    const runs = normalizeWorkflowRunRequest(value, items);
    return runs.ok
      ? { ok: true, value: { family: 'workflow_run', ...runs.value } }
      : runs;
  }
  if (items.length > MAX_GITHUB_PULL_REQUEST_WATCH_ITEMS) {
    return {
      ok: false,
      code: 'capacity_exceeded',
      message: `A GitHub pull request watcher can include at most ${MAX_GITHUB_PULL_REQUEST_WATCH_ITEMS} pull requests.`,
      field: 'items',
    };
  }
  if (hasInvalidScalarFields(value)) return invalidWatchGitHubItems();
  const notifyOn = normalizePullRequestNotifyOn(value.notifyOn);
  if (!notifyOn.ok) return notifyOn;
  const targets = normalizeGitHubPullRequestTargets({
    items,
    repository: value.repository,
    repositoryCandidates: options.repositoryCandidates,
  });
  if (!targets.ok) return targets;
  return {
    ok: true,
    value: {
      family: 'pull_request',
      items: targets.targets,
      ...(notifyOn.selection ? { notifyOn: notifyOn.selection } : {}),
      ...optionalWatcherFields(value),
    },
  };
}

export function isDefaultPullRequestNotificationSelection(
  selection: GitHubPullRequestNotificationSelection,
): boolean {
  return !selection.queueEntered && selection.queuePhases.length === 0;
}

/** `"any"` or a list of known phases, deduplicated in lifecycle order. */
function normalizeQueuePhases(value: unknown): PrMergeQueueKnownPhase[] | null {
  if (value === undefined) return [];
  if (value === 'any') return [...PR_MERGE_QUEUE_KNOWN_PHASES];
  if (!Array.isArray(value) || !value.every(isPrMergeQueueKnownPhase)) {
    return null;
  }
  return PR_MERGE_QUEUE_KNOWN_PHASES.filter((phase) => value.includes(phase));
}

/**
 * Normalize pull request `notifyOn`; `selection` is omitted for the default
 * (absent, `{}`, or a queue selection that selects nothing).
 */
function normalizePullRequestNotifyOn(
  value: unknown,
):
  | { ok: true; selection?: GitHubPullRequestNotificationSelection }
  | Extract<WatchGitHubItemsResult, { ok: false }> {
  if (value === undefined) return { ok: true };
  const notifyOn = recordValue(value);
  if (
    !notifyOn ||
    !hasOnlyKeys(notifyOn, WATCH_GITHUB_PULL_REQUEST_NOTIFY_KEYS)
  ) {
    return invalidWatchGitHubItems(PULL_REQUEST_NOTIFY_ON_MESSAGE, 'notifyOn');
  }
  if (notifyOn.queue === undefined) return { ok: true };
  const queue = recordValue(notifyOn.queue);
  if (
    !queue ||
    !hasOnlyKeys(queue, WATCH_GITHUB_PULL_REQUEST_QUEUE_KEYS) ||
    (queue.entered !== undefined && typeof queue.entered !== 'boolean')
  ) {
    return invalidWatchGitHubItems(PULL_REQUEST_NOTIFY_ON_MESSAGE, 'notifyOn');
  }
  const queuePhases = normalizeQueuePhases(queue.phases);
  if (!queuePhases) {
    return invalidWatchGitHubItems(
      PULL_REQUEST_QUEUE_PHASES_MESSAGE,
      'notifyOn',
    );
  }
  const selection: GitHubPullRequestNotificationSelection = {
    queueEntered: queue.entered === true,
    queuePhases,
  };
  return isDefaultPullRequestNotificationSelection(selection)
    ? { ok: true }
    : { ok: true, selection };
}

/**
 * Validate the bounded workflow-run request envelope without resolving
 * workflow references. Pull request items are rejected; route mixed-family
 * callers through {@link normalizeWatchGitHubItemsFamilyRequest}.
 */
export function normalizeWatchGitHubItemsRequest(
  input: unknown,
): NormalizeWatchGitHubItemsRequestResult {
  const envelope = readWatchGitHubItemsEnvelope(input);
  if (!envelope.ok) return envelope;
  return envelope.family === 'workflow_run'
    ? normalizeWorkflowRunRequest(envelope.value, envelope.items)
    : invalidWatchGitHubItems(
        'Pull request items require the pull request watcher.',
        'items',
      );
}

function findPullRequestUrlAsRun(
  items: unknown[],
): Extract<WatchGitHubItemsResult, { ok: false }> | null {
  const itemIndex = items.findIndex((item) =>
    isGitHubPullRequestUrl(
      isRecord(item) && item.kind === 'workflow_run' ? item.target : item,
    ),
  );
  return itemIndex >= 0
    ? {
        ok: false,
        code: 'invalid_reference',
        message: PULL_REQUEST_URL_AS_RUN_MESSAGE,
        itemIndex,
        field: 'items',
      }
    : null;
}

function normalizeWorkflowRunRequest(
  value: Record<string, unknown>,
  items: unknown[],
): NormalizeWatchGitHubItemsRequestResult {
  const invalid = invalidWatchGitHubItems;
  if (items.length > MAX_GITHUB_WORKFLOW_RUN_WATCH_ITEMS) {
    return {
      ok: false,
      code: 'capacity_exceeded',
      message: 'A GitHub workflow watcher can include at most 20 runs.',
      field: 'items',
    };
  }
  const pullRequestUrlAsRun = findPullRequestUrlAsRun(items);
  if (pullRequestUrlAsRun) return pullRequestUrlAsRun;
  if (!items.every(isWatchGitHubItemInput)) {
    return invalid(undefined, 'items');
  }
  if (hasInvalidScalarFields(value)) return invalid();
  const notifyOn = recordValue(value.notifyOn);
  if (notifyOn && 'queue' in notifyOn) {
    return invalid(WORKFLOW_RUN_QUEUE_MESSAGE, 'notifyOn');
  }
  if (!notifyOn || !hasOnlyKeys(notifyOn, WATCH_GITHUB_NOTIFY_KEYS)) {
    return invalid(undefined, 'notifyOn');
  }
  const run = notifyOn.run === undefined ? null : recordValue(notifyOn.run);
  const jobs = notifyOn.jobs === undefined ? null : recordValue(notifyOn.jobs);
  if (
    (notifyOn.run !== undefined &&
      (!run || !hasOnlyKeys(run, WATCH_GITHUB_RUN_NOTIFY_KEYS))) ||
    (notifyOn.jobs !== undefined &&
      (!jobs || !hasOnlyKeys(jobs, WATCH_GITHUB_JOB_NOTIFY_KEYS)))
  ) {
    return invalid(undefined, 'notifyOn');
  }
  const runStatuses = run?.statuses ?? notifyOn.statuses;
  const runConclusions = run?.conclusions ?? notifyOn.conclusions;
  const jobConclusions = jobs?.conclusions;
  if (
    runStatuses === undefined &&
    runConclusions === undefined &&
    jobConclusions === undefined
  ) {
    return invalid(
      'Select notifyOn.run statuses/conclusions or notifyOn.jobs conclusions.',
      'notifyOn',
    );
  }
  const statuses =
    runStatuses === undefined
      ? []
      : normalizeSelection(
          runStatuses,
          GITHUB_WORKFLOW_RUN_INTERMEDIATE_STATUSES,
        );
  const conclusions =
    runConclusions === undefined
      ? []
      : normalizeSelection(runConclusions, GITHUB_WORKFLOW_RUN_CONCLUSIONS);
  const normalizedJobConclusions =
    jobConclusions === undefined
      ? []
      : normalizeSelection(jobConclusions, GITHUB_WORKFLOW_JOB_CONCLUSIONS);
  if (
    !statuses ||
    !conclusions ||
    !normalizedJobConclusions ||
    statuses.length + conclusions.length + normalizedJobConclusions.length === 0
  ) {
    return invalid(undefined, 'notifyOn');
  }
  return {
    ok: true,
    value: {
      items,
      notifyOn: {
        statuses,
        conclusions,
        jobConclusions: normalizedJobConclusions,
      },
      ...(typeof value.repository === 'string'
        ? { repository: value.repository }
        : {}),
      ...optionalWatcherFields(value),
    },
  };
}

/** Validate and canonicalize a model-supplied WatchGitHubItems request. */
export function normalizeWatchGitHubItemsInput(
  input: unknown,
): NormalizeWatchGitHubItemsResult {
  const request = normalizeWatchGitHubItemsRequest(input);
  if (!request.ok) return request;
  const value = recordValue(input);
  const invalid = (
    message = 'Invalid WatchGitHubItems input.',
  ): Extract<WatchGitHubItemsResult, { ok: false }> => ({
    ok: false,
    code: 'invalid_input',
    message,
  });
  if (!value) return invalid();
  if (
    (value.label !== undefined && typeof value.label !== 'string') ||
    (value.followUpInstruction !== undefined &&
      typeof value.followUpInstruction !== 'string') ||
    (value.allowDuplicate !== undefined &&
      typeof value.allowDuplicate !== 'boolean')
  ) {
    return invalid();
  }

  const sourceIndexByKey = new Map<string, number>();
  const items: NormalizedWatchGitHubItemsInput['items'] = [];
  for (let index = 0; index < request.value.items.length; index += 1) {
    const item = recordValue(request.value.items[index]);
    if (
      !item ||
      !hasOnlyKeys(item, WATCH_GITHUB_ITEM_KEYS) ||
      item.kind !== 'workflow_run'
    ) {
      return invalid();
    }
    const repository = normalizeRepository(item.repository);
    const runId = normalizeRunId(item.runId);
    const requestedAttempt =
      item.requestedAttempt === undefined
        ? undefined
        : typeof item.requestedAttempt === 'number' &&
            Number.isSafeInteger(item.requestedAttempt) &&
            item.requestedAttempt > 0
          ? item.requestedAttempt
          : null;
    if (!repository || !runId || requestedAttempt === null) return invalid();
    const key = `${repository}/${runId}/${requestedAttempt ?? ''}`;
    if (sourceIndexByKey.has(key)) {
      return {
        ok: false,
        code: 'duplicate_item',
        message: 'The same GitHub workflow run was supplied more than once.',
        itemIndex: index,
      };
    }
    sourceIndexByKey.set(key, index);
    items.push({
      kind: 'workflow_run',
      repository,
      runId,
      ...(requestedAttempt ? { requestedAttempt } : {}),
    });
  }

  const { statuses, conclusions, jobConclusions } = request.value.notifyOn;

  items.sort((left, right) => {
    const repositoryOrder = left.repository.localeCompare(right.repository);
    return repositoryOrder !== 0
      ? repositoryOrder
      : BigInt(left.runId) < BigInt(right.runId)
        ? -1
        : BigInt(left.runId) > BigInt(right.runId)
          ? 1
          : (left.requestedAttempt ?? 0) - (right.requestedAttempt ?? 0);
  });
  return {
    ok: true,
    value: {
      items,
      notifyOn: { statuses, conclusions, jobConclusions },
      ...(typeof value.label === 'string' ? { label: value.label } : {}),
      ...(typeof value.followUpInstruction === 'string'
        ? { followUpInstruction: value.followUpInstruction }
        : {}),
      ...(typeof value.allowDuplicate === 'boolean'
        ? { allowDuplicate: value.allowDuplicate }
        : {}),
    },
    sourceIndexByKey,
  };
}

const MAX_GITHUB_WATCHER_DISPLAY_SAMPLES = 5;

/** Persisted only when it differs from the default; phases are unique. */
function isPersistedPullRequestNotificationSelection(
  value: unknown,
): value is GitHubPullRequestNotificationSelection {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['queueEntered', 'queuePhases']) ||
    typeof value.queueEntered !== 'boolean' ||
    !Array.isArray(value.queuePhases) ||
    !value.queuePhases.every(isPrMergeQueueKnownPhase) ||
    new Set(value.queuePhases).size !== value.queuePhases.length
  ) {
    return false;
  }
  return !isDefaultPullRequestNotificationSelection({
    queueEntered: value.queueEntered,
    queuePhases: value.queuePhases,
  });
}

/** Strict shape check for a persisted `github_pull_requests` target. */
export function isPersistedGitHubPullRequestTarget(
  value: unknown,
): value is Extract<AppAdvisorWatcherTarget, { kind: 'github_pull_requests' }> {
  if (
    !isRecord(value) ||
    value.kind !== 'github_pull_requests' ||
    !hasOnlyKeys(value, ['kind', 'items', 'notifyOn', 'display']) ||
    (value.notifyOn !== undefined &&
      !isPersistedPullRequestNotificationSelection(value.notifyOn)) ||
    !Array.isArray(value.items) ||
    value.items.length === 0 ||
    value.items.length > MAX_GITHUB_PULL_REQUEST_WATCH_ITEMS ||
    !isRecord(value.display)
  ) {
    return false;
  }
  const keys = new Set<string>();
  for (const item of value.items) {
    if (
      !isRecord(item) ||
      !hasOnlyKeys(item, ['kind', 'repository', 'number']) ||
      item.kind !== 'pull_request' ||
      typeof item.repository !== 'string' ||
      normalizeGitHubRepositoryReference(item.repository) !== item.repository ||
      typeof item.number !== 'number' ||
      normalizeGitHubPullRequestNumber(item.number) !== item.number
    ) {
      return false;
    }
    keys.add(`${item.repository}#${item.number}`);
  }
  const { repositories, sample } = value.display;
  return (
    keys.size === value.items.length &&
    Array.isArray(repositories) &&
    repositories.length <= MAX_GITHUB_PULL_REQUEST_WATCH_ITEMS &&
    repositories.every((entry) => typeof entry === 'string') &&
    Array.isArray(sample) &&
    sample.length <= MAX_GITHUB_WATCHER_DISPLAY_SAMPLES &&
    sample.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.repository === 'string' &&
        normalizeGitHubPullRequestNumber(entry.number) === entry.number &&
        (entry.title === undefined || typeof entry.title === 'string'),
    )
  );
}
